/**
 * A run removes the copy of the repository it made itself, on a machine whose hold keeps every worktree (treePolicy.ts).
 * The hold refuses `cast ws destroy`; this is the one exception to it (ct-120191), and only while every condition here
 * is shown to be true. Whatever is not, or cannot be read, means the copy stays:
 *
 *   - this machine is one the caller names, by device id, and it is not reserved for records. No hold names the copy
 *     itself: this is an exception to a hold on the whole machine only
 *   - the marker written when the copy was made names this run, this folder and this very checkout
 *   - git has no change and no untracked file there, and every file it ignores is known to be rebuildable (packages as
 *     a setup of cast's left them, and what a build writes), is the same in the main checkout itself, as the env files
 *     cast copied in are, or is the same as a file in a commit the copy stood on. Whatever else was written among the
 *     packages later is not. Recordings, results, dumps and whatever kind
 *     of file comes next are not either. The setup log cast wrote there is copied beside the marker first
 *   - git hides nothing there but files its sparse-checkout leaves out one by one, and those are not on disk
 *   - the commit it stands on is on GitHub, asked now; a local branch is not enough. So is each commit it stood on
 *     before, or the exact change of that one, under the commit a rebase made of it. No stash was made there
 *   - cast has a record of it, and no session worked in it
 *   - no process has anything open in it, and after that look nothing above has changed. A system service whose files
 *     only root may see is passed over by its name and the place it runs in (mayPassOver), and so is a
 *     `sudo` that only waits for the command it started, which is looked at itself
 *
 * Then a plain `git worktree remove`. Its branch stays. All of it, from the first look to cast's record moved aside, runs
 * under the workspace's operation lock, which an acquire, a heal and a destroy of the same name take too.
 *
 * A refusal says whether a later look could find otherwise (`again`), for the second try (workflow/runCopyLater.ts).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { codecastPath } from "../codecastDir.js";
import { HELD_COMMITS } from "../gitRead.js";
import { spawnSync } from "../proc.js";
import { folderId, type MadeTree } from "./madeTree.js";
import { withWorkspaceOperation } from "./portReservations.js";
import { WORKTREES_DIR } from "./trash.js";
import { heldBesidesHost } from "./treePolicy.js";

/** System services whose open files this user may not read, as the line machines run them, by the 15 letters the kernel keeps. */
const SERVICES = new Set([
  "(sd-pam)", "ModemManager", "acpid", "agetty", "amazon-ssm-agen", "chronyd", "cron", "dbus-daemon", "fwupd", "irqbalance", "multipathd",
  "networkd-dispat", "polkitd", "postgres", "rsyslogd", "snapd", "sshd", "systemd", "systemd-journal", "systemd-logind", "systemd-network",
  "systemd-resolve", "systemd-udevd", "udisksd", "unattended-upgr",
]);
/** Services passed over in their own unit alone: earlyoom runs as a user systemd makes up for it, packagekitd as root. */
const IN_OWN_UNIT = new Map([["earlyoom", "/system.slice/earlyoom.service"], ["packagekitd", "/system.slice/packagekit.service"]]);
/** Processes of this user that hide theirs as well, wherever they run. */
const OWN_BY_NAME = new Set(["gpg-agent", "sshd"]);
/** Root's half of an SSH login, which runs in the login's own session; newer systems use the second name. */
const LOGIN = new Set(["sshd", "sshd-session"]);
const GITHUB = /^(https:\/\/|ssh:\/\/git@|git@)github\.com[:/]/;
const SHA = /^[0-9a-f]{40}$/;
/** The folders and files a package install or a build leaves; git ignores them all. */
const BUILT_DIRS = new Set(["node_modules", "dist", "dist-ssr", ".turbo"]);
const BUILT_FILES = /\.(bun-build|tsbuildinfo)$/;
/** What a build writes into its folder. A person's report or result can be JSON, a page or a picture, so those are not here. */
const BUILT_IN_DIR = /\.(js|mjs|cjs|jsx|ts|mts|cts|tsx|map|css|wasm|ico|woff2?|ttf|tsbuildinfo)$|^(package|manifest)\.json$/;
/** Where vite writes its bundled config for the moment it loads it, and the name it gives that; the folder stays, empty. */
const VITE_TEMP = "packages/web/node_modules/.vite-temp";
const VITE_TEMP_FILE = /^vite\.([\w-]+\.)*config\.ts\.timestamp-\d+-[0-9a-f]+\.mjs$/;
const SETUP_LOGS = ".codecast/logs/";
const SETUP_LOG = /^setup-(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.log$/;

export interface CopyMarker extends MadeTree {
  run: string;
  tree: string;
  repo: string;
  /** By the log of each setup that ran later: the first of what stood among the packages then and was nobody's to rebuild (noteBeforeSetup). */
  setups?: Record<string, string[]>;
}

/** Where markers lie in a repository's git folder, outside every worktree, one per run. */
export const RUN_COPIES = path.join("codecast", "run-copies");

/** Why a later look could find otherwise: a `process` hid its open files, or something `else` of the moment. Not set for what was found in the copy itself. */
export type Again = "process" | "else";
export class Stays extends Error { constructor(why: string, readonly again?: Again) { super(why); } }
const stays = (why: string, again?: Again): never => { throw new Stays(why, again); };

function run(cmd: string, args: string[], opts: { input?: string; ok?: number[]; timeout?: number } = {}): { status: number; stdout: string; stderr: string } {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|NAMESPACE)$/.test(k)));
  const r = spawnSync(cmd, args, { cwd: "/", encoding: "utf-8", input: opts.input, timeout: opts.timeout ?? 120_000, maxBuffer: 1 << 28, env: { ...env, LC_ALL: "C", CODECAST_NO_AUTO_UPDATE: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" } });
  if (r.error || r.status === null) return stays(`${cmd} ${args.find((a) => /^[a-z]/.test(a)) ?? ""} gave no answer`, "else");
  if (!(opts.ok ?? [0]).includes(r.status)) return stays(`${cmd} failed: ${r.stderr.trim().split("\n").pop()}`, "else");
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const git = (at: string, ...args: string[]) => run("git", ["-C", at, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args]).stdout;
const line = (at: string, ...args: string[]) => git(at, ...args).trim();
const lines = (text: string) => text.split("\n").filter(Boolean);

const readMarker = (record: string) => JSON.parse(fs.readFileSync(record, "utf-8")) as CopyMarker;
function writeMarker(record: string, marker: CopyMarker): void {
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(`${record}.new`, JSON.stringify(marker));
  fs.renameSync(`${record}.new`, record);
}

/** Written by the run whose acquire made the copy, with that acquire's proof. Refused when another folder stands there now. */
export function markOwnCopy(record: string, copy: { run: string; tree: string; made: MadeTree }): void {
  const tree = fs.realpathSync(copy.tree);
  if (folderId(tree) !== copy.made.id) throw new Error("another folder stands where it was made");
  writeMarker(record, { run: copy.run, tree, ...copy.made, repo: line(tree, "rev-parse", "--path-format=absolute", "--git-common-dir") });
}

/**
 * A setup is about to run in `tree` and write the log `log`. In a marked copy, what was written among the packages until
 * now is noted in the marker: the setup may move the times of it, and they are all that shows it (writtenLater). A setup
 * goes on without its note. What it writes then counts as anybody's, and the copy stays.
 */
export function noteBeforeSetup(tree: string, log: string): void {
  try {
    if (!fs.existsSync(path.join(tree, ".git"))) return;
    const at = fs.realpathSync(tree);
    const markers = path.join(line(at, "rev-parse", "--path-format=absolute", "--git-common-dir"), RUN_COPIES);
    if (!fs.existsSync(markers)) return;
    for (const name of fs.readdirSync(markers).filter((n) => n.endsWith(".json"))) {
      const record = path.join(markers, name);
      const marker = readMarker(record);
      if (marker.tree !== at || marker.id !== folderId(at)) continue;
      const admin = requireOwn(marker, marker.run);
      const written = writtenLater(at, path.dirname(marker.repo), marker, stoodOn(admin, line(at, "rev-parse", "--verify", "HEAD^{commit}")));
      writeMarker(record, { ...marker, setups: { ...marker.setups, [log]: written.slice(0, 20) } });
    }
  } catch {}
}

/** This machine's device id as cast recorded it (remote/device.ts), or null where that does not name this hardware. */
function thisMachine(): string | null {
  if (process.platform !== "linux") return null;
  const binding = JSON.parse(fs.readFileSync(codecastPath(".device_binding.json"), "utf-8")) as { hw?: string; id?: string };
  return binding.hw && binding.hw === fs.readFileSync("/etc/machine-id", "utf-8").trim() ? binding.id ?? null : null;
}

/** The purpose somebody reserved this machine for, or null. Read from cast's list of machines, by device id. */
function reservedFor(machine: string): string | null {
  const list = JSON.parse(run("cast", ["devices", "ls", "--json"]).stdout) as { this_device?: string; devices?: Array<{ device_id?: string; reserved_for?: string | null }> };
  const row = list.devices?.find((d) => d.device_id === machine);
  if (list.this_device !== machine || !row) return stays("cast's list of machines does not name this one");
  return row.reserved_for || null;
}
/** A reservation says what a machine is used for; one for keeping records is about what lies on it. */
const FOR_RECORDS = /\b(records?|evidence|legal)\b/i;

function requireOwn(marker: CopyMarker, runId: string): string {
  if (!runId || marker.run !== runId) stays("another run made it");
  if (fs.realpathSync(marker.tree) !== marker.tree || folderId(marker.tree) !== marker.id) stays("it is not the copy the marker names");
  const admin = line(marker.tree, "rev-parse", "--path-format=absolute", "--git-dir");
  if (line(marker.tree, "rev-parse", "--path-format=absolute", "--git-common-dir") !== marker.repo || path.dirname(admin) !== path.join(marker.repo, "worktrees")) stays("it is not a worktree of the repository the marker names");
  // Half a rebase or merge, a bisect, a lock: somebody is not done here.
  const open = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "index.lock", "locked"].find((f) => fs.existsSync(path.join(admin, f)));
  if (open) stays(`git has work open there (${open})`);
  if (line(marker.tree, "for-each-ref", "--format=%(refname)", "refs/worktree/", "refs/bisect/")) stays("it holds refs of its own");
  return admin;
}

/** The workspace record cast keeps beside the worktrees folder, for a copy `cast ws acquire` made. */
const castRecord = (tree: string) => path.join(path.dirname(path.dirname(tree)), "workspaces", path.basename(tree));

function requireNoSession(tree: string): void {
  const state = path.join(castRecord(tree), "state.json");
  // cast writes one for every copy it makes, so without it nobody can say who worked here.
  if (!fs.existsSync(state)) stays("cast has no record of it");
  const { sessions = [] } = JSON.parse(fs.readFileSync(state, "utf-8")) as { sessions?: unknown };
  if (!Array.isArray(sessions)) return stays("cast's record of it cannot be read");
  if (sessions.length) stays("a session worked in it");
}

/** Whether the main checkout holds the file `rel` of the copy as well: a plain file with the same bytes, in its own folders and not through a link. */
function alsoInMain(tree: string, main: string, rel: string): boolean {
  const [a, b] = [path.join(tree, rel), path.join(main, rel)];
  const [x, y] = [a, b].map((p) => fs.lstatSync(p, { throwIfNoEntry: false }));
  if (!x?.isFile() || !y?.isFile() || x.size !== y.size) return false;
  const kept = fs.realpathSync(b);
  if (kept !== path.join(fs.realpathSync(main), rel) || kept.startsWith(`${tree}/`)) return false;
  return fs.readFileSync(a).equals(fs.readFileSync(b));
}

/**
 * When cast set the copy up again (setup.ts): from the time in a log's name to its last line. One that failed or was cut
 * short says no end. One without a note of what stood there before may have written over that, so it does not count.
 */
function setupTimes(tree: string, noted: CopyMarker["setups"] = {}): Array<[number, number]> {
  const dir = path.join(tree, SETUP_LOGS);
  return (fs.existsSync(dir) ? fs.readdirSync(dir) : []).flatMap((name): Array<[number, number]> => {
    const at = SETUP_LOG.exec(name);
    if (!at || !noted[name] || !fs.lstatSync(path.join(dir, name)).isFile()) return [];
    const text = fs.readFileSync(path.join(dir, name), "utf-8");
    if (!text.startsWith("=== workspace setup @ ") || !text.endsWith("\n=== setup complete ===\n")) return [];
    return [[Date.parse(`${at[1]}:${at[2]}:${at[3]}.${at[4]}Z`), fs.statSync(path.join(dir, name)).mtimeMs]];
  });
}

/**
 * What came or changed after `since`, when the copy's setup was done. The inode's own time tells, which nobody can set
 * back. An install links its files out of its cache, and another install doing the same moves that time too, so a file
 * with a link outside the copy is passed over: its bytes are there as well. A folder moved in keeps the old time on
 * every file in it and has a new one itself, so a folder counts where nothing in it explains its own change. Only what
 * itself keeps the copy explains one: a file that `main` or a commit in `stood` also holds may lie beside older ones.
 * A setup can run again, after a rebase for one: what changed while it ran is its own, as a patch it puts on a package.
 * It may also have touched what lay there before, which only the note from before it tells (noteBeforeSetup).
 * Vite's folder for its bundled config is passed over while it holds nothing else.
 */
function writtenLater(tree: string, main: string, { at: since, setups: noted }: CopyMarker, stood: Set<string>): string[] {
  if (!Number.isFinite(Date.parse(since))) stays("its marker says no time");
  const later = run("find", [tree, "(", "-type", "f", "-o", "-type", "d", ")", "-newerct", since, "-print0"], { timeout: 600_000 }).stdout.split("\0").filter(Boolean).sort();
  const all = later.map((at) => ({ at, st: fs.lstatSync(at) }));
  const here = new Map<number, number>();
  for (const { st } of all) here.set(st.ino, (here.get(st.ino) ?? 0) + 1);
  const setups = setupTimes(tree, noted);
  const temp = path.join(tree, VITE_TEMP);
  const vites = (at: string, st: fs.Stats) => (at === temp
    ? fs.readdirSync(at, { withFileTypes: true }).every((e) => e.isFile() && VITE_TEMP_FILE.test(e.name))
    : path.dirname(at) === temp && st.isFile() && VITE_TEMP_FILE.test(path.basename(at)));
  // Among packages only: elsewhere git tells what is new.
  const own = all.filter(({ at, st }) => at.includes("/node_modules/", tree.length) && !setups.some(([from, to]) => st.ctimeMs >= from && st.ctimeMs <= to) && !vites(at, st));
  const named = (some: typeof all) => some.map(({ at }) => path.relative(tree, at));
  const files = notCommitted(tree, named(own.filter(({ st }) => st.isFile() && here.get(st.ino)! >= st.nlink)).filter((rel) => !alsoInMain(tree, main, rel)), stood);
  const folders = named(own.filter(({ st }) => st.isDirectory()));
  const explained = new Set([...files, ...folders].map((rel) => path.dirname(rel)));
  return [...files, ...folders.filter((rel) => !explained.has(rel))].sort();
}

/** Every commit the copy ever stood on, by its own HEAD log. */
function stoodOn(admin: string, head: string): Set<string> {
  const log = lines(fs.readFileSync(path.join(admin, "logs", "HEAD"), "utf-8")).flatMap((l) => l.split(" ", 2));
  const stood = new Set([head, ...log].filter((c) => !/^0+$/.test(c)));
  if ([...stood].some((c) => !SHA.test(c))) stays("git's record of its commits cannot be read");
  return stood;
}

/**
 * Those of `rels` whose bytes no commit in `stood` has. An install links the repository's own packages from its source,
 * and a rebase or an edit there moves the time of the file both names share.
 */
function notCommitted(tree: string, rels: string[], stood: Set<string>): string[] {
  const files = rels.filter((rel) => !rel.includes("\n") && fs.lstatSync(path.join(tree, rel)).isFile());
  if (!files.length) return rels;
  const ids = lines(run("git", ["-C", tree, "hash-object", "--no-filters", "--stdin-paths"], { input: `${files.map((rel) => path.join(tree, rel)).join("\n")}\n` }).stdout);
  if (ids.length !== files.length) return rels;
  const blobs = new Set([...stood].flatMap((c) => git(tree, "ls-tree", "-r", "-z", c).split("\0").map((l) => l.split(/[ \t]/, 3)[2])));
  const known = new Set(files.filter((_, n) => blobs.has(ids[n])));
  return rels.filter((rel) => !known.has(rel));
}

/**
 * Files git was told to look away from would not show as changed. The one kind that may be there: files a sparse-checkout
 * leaves out by name, `/*` and then one `!/path` for each, exactly those, and none of them on disk. A staged change to one
 * shows in git's status.
 */
function requireNothingHidden(tree: string, admin: string): void {
  const flagged = git(tree, "ls-files", "-v", "-z").split("\0").filter((l) => /^(?:[a-z]|S) /.test(l));
  if (!flagged.length) return;
  const hides = () => stays("git is told to ignore changes to some of its files");
  if (flagged.some((l) => !l.startsWith("S "))) hides();
  const pattern = path.join(admin, "info", "sparse-checkout");
  const [everything, ...out] = fs.existsSync(pattern) ? lines(fs.readFileSync(pattern, "utf-8")) : [];
  if (everything !== "/*" || out.some((l) => !/^!\/[^*?[\]\\]*[^*?[\]\\/\s]$/.test(l))) hides();
  const left = flagged.map((l) => l.slice(2));
  const named = new Set(out.map((l) => l.slice(2)));
  if (left.length !== named.size || left.some((rel) => !named.has(rel))) hides();
  if (left.some((rel) => fs.lstatSync(path.join(tree, rel), { throwIfNoEntry: false }))) stays("a file git leaves out is there all the same");
}

/** Returns the setup logs, the one thing besides packages and build output that may be there; `main` and the commits it `stood` on hold what may be there as a copy. */
function requireNothingWritten(tree: string, main: string, marker: CopyMarker, stood: Set<string>): string[] {
  // git says no more than the folder's name for a repository that somebody made in an ignored one.
  if (run("find", [tree, "-mindepth", "2", "-name", ".git", "-print", "-quit"]).stdout) stays("another repository lies in it");
  const logs: string[] = [];
  const unknown: string[] = [];
  const list = (rel: string) => fs.readdirSync(path.join(tree, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  /** Every file below, and every link itself, never what a link leads to. */
  const all = (rel: string): string[] => list(rel).flatMap((e) => (e.isDirectory() ? all(`${rel}/${e.name}`) : [`${rel}/${e.name}`]));
  // Packages are folders and links. A file beside them is no package's, and one written among them since is nobody's to rebuild.
  const later = writtenLater(tree, main, marker, stood);
  const packages = (rel: string) => {
    const beside = list(rel).filter((e) => e.isFile() && !/^\.(package-lock\.json|modules\.yaml|yarn-integrity)$/.test(e.name)).map((e) => `${rel}/${e.name}`);
    unknown.push(...new Set([...beside, ...later.filter((at) => at.startsWith(`${rel}/`))]));
  };
  const built = (rel: string): void => {
    for (const e of list(rel)) {
      const at = `${rel}/${e.name}`;
      if (e.isDirectory()) (e.name === "node_modules" ? packages : built)(at);
      else if (!e.isFile() || !BUILT_IN_DIR.test(e.name)) unknown.push(at);
    }
  };
  for (const entry of git(tree, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching").split("\0").filter(Boolean)) {
    if (!entry.startsWith("!! ")) stays("it holds files that are not committed");
    const rel = entry.slice(3).replace(/\/$/, "");
    const name = path.basename(rel);
    const isDir = fs.lstatSync(path.join(tree, rel)).isDirectory();
    if (`${rel}/` === SETUP_LOGS || rel.startsWith(SETUP_LOGS)) {
      for (const log of isDir ? all(rel) : [rel]) (/^setup-[^/]*\.log$/.test(log.slice(SETUP_LOGS.length)) ? logs : unknown).push(log);
    } else if (isDir && name === "node_modules") packages(rel);
    else if (isDir && BUILT_DIRS.has(name)) built(rel);
    else if (isDir) unknown.push(...all(rel));
    else if (!BUILT_FILES.test(name)) unknown.push(rel);
  }
  const only = notCommitted(tree, unknown.filter((rel) => !alsoInMain(tree, main, rel)), stood);
  if (only.length) stays(`it holds ${only.length} ignored ${only.length === 1 ? "file" : "files"} not known to be rebuildable, the first is ${only[0]}`);
  const before = Object.values(marker.setups ?? {}).flat()[0];
  if (before) stays(`something was written among its packages before a setup ran there again, the first is ${before}`);
  return logs;
}

/** What a commit changed against its parent, as one id: a rebased commit has the same one, a changed one does not. Null for what cannot be told. */
function changeOf(repo: string, commit: string): string | null {
  const patch = git(repo, "diff-tree", "-p", "--root", "--no-commit-id", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", commit);
  // Bytes that are no UTF-8 were lost in reading, so two different files could look the same.
  if (!patch || patch.includes("\uFFFD")) return null;
  return run("git", ["-C", repo, "patch-id", "--verbatim"], { input: patch }).stdout.split(" ")[0] || null;
}

/**
 * The first of these commits whose change GitHub does not have, or undefined. A run rebases its branch and pushes that,
 * so the commits from before are in no branch, while the same change by the same author at the same time is.
 * A merge has no change of its own that could be compared, so it counts as missing.
 */
function changeMissing(repo: string, missing: string[], there: string): string | undefined {
  const facts = missing.map((c) => { const [parents, author, made] = line(repo, "show", "-s", "--format=%P%x00%at %ae%x00%ct", c).split("\0"); return { c, merge: parents.includes(" "), author, made: Number(made) }; });
  const since = Math.min(...facts.map((f) => f.made)) - 86_400;
  const byAuthor = new Map<string, string[]>();
  for (const l of lines(run("git", ["-C", repo, "log", "--stdin", "--no-merges", `--since=${since}`, "--format=%H %at %ae"], { input: there }).stdout)) {
    const key = l.slice(41);
    byAuthor.set(key, [...(byAuthor.get(key) ?? []), l.slice(0, 40)]);
  }
  return facts.find(({ c, merge, author }) => {
    const change = merge ? null : changeOf(repo, c);
    return !change || !(byAuthor.get(author) ?? []).some((other) => changeOf(repo, other) === change);
  })?.c;
}

/** The copy's commit is on GitHub, and each it stood on before is too, itself or as the same change after a rebase. No stash was made on one. */
function requireCommitsOnGithub(marker: CopyMarker, admin: string, head: string): void {
  const stood = stoodOn(admin, head);
  // A stash's first parent is the commit it was made on.
  if (run("git", ["-C", marker.repo, "rev-parse", "--verify", "-q", "refs/stash"], { ok: [0, 1] }).stdout.trim()) {
    if (lines(git(marker.repo, "log", "-g", "--format=%P", "refs/stash", "--")).some((parents) => stood.has(parents.split(" ")[0]))) stays("a stash was made on a commit it stood on");
  }
  // Both as configured and as git resolves it.
  if (![line(marker.repo, "config", "--get", "remote.origin.url"), line(marker.repo, "ls-remote", "--get-url", "origin")].every((u) => GITHUB.test(u))) stays("its origin is not GitHub");
  const refs = lines(git(marker.repo, "ls-remote", "origin")).map((l) => l.split("\t"));
  const held = (tips: string[]) => (tips.length ? lines(run("git", ["-C", marker.repo, ...HELD_COMMITS], { input: `${[...new Set(tips)].join("\n")}\n`, timeout: 600_000 }).stdout) : []);
  /** The first commit it stood on that is not among these of GitHub's, or undefined. */
  const notIn = (there: string[]) => {
    const missing = lines(run("git", ["-C", marker.repo, "rev-list", "--stdin"], { input: `${[...stood].join("\n")}\n${there.map((t) => `^${t}`).join("\n")}\n` }).stdout);
    // The commit it stands on must be there itself; for one from before a rebase its change is enough.
    return missing.includes(head) ? head : missing.length ? changeMissing(marker.repo, missing, `${there.join("\n")}\n`) : undefined;
  };
  // All of GitHub's branches are asked last. Looking 32,380 of them up took git a minute and a half on a busy machine, as
  // over half are not held here and each of those costs a look through every pack (Jan 1, ct-123440). Most finished
  // changes are in the default branch or a branch that ends on a commit it stood on, and nearly all the rest in one that
  // a local ref names.
  const named = new Set(lines(git(marker.repo, "for-each-ref", "--format=%(objectname)")));
  let only: string | undefined = head;
  for (const ask of [([id, name]: string[]) => name === "HEAD" || stood.has(id), ([id]: string[]) => named.has(id), () => true]) {
    const there = held(refs.filter(ask).map(([id]) => id));
    if (there.length) only = notIn(there);
    if (!only) return;
  }
  stays(`its commit ${only.slice(0, 12)} is not on GitHub`);
}

const code = (err: unknown) => (err as NodeJS.ErrnoException).code;
const gone = (err: unknown) => ["ENOENT", "ESRCH"].includes(code(err) ?? "");

export interface HiddenProcess { name: string; parent: string; uid: number | null; /** /proc/<pid>/cgroup, or null where it cannot be read. */ cgroup: string | null; /** What started it and what it started, where that can be read. */ kin?: { parent: string; parentUid: number | null; children: number } }

const WAITERS = new Set(["sudo", "systemd-run", "unshare", "nsenter"]);
/**
 * A `sudo` of this user that waits for the command it started, a `systemd-run` under one that waits for its service, and
 * root's `unshare` or `nsenter` that waits for the program it put in a namespace (either becomes that program itself
 * unless it has to wait): tests in a closed network run that way for hours, and one or another of these kept every copy on
 * Codecast Worker 7 for days (ct-123397). They only wait, with the folder and the output they were started with, and a file that output
 * goes to is judged with the copy's other files. What does the work is the command or the service, which is looked at
 * like any other process: one that is hidden too, a root shell for one, keeps the copy by its own name. A sudo whose
 * command is not among the processes looked at may be about to start it, and keeps the copy. In a terminal of its own
 * sudo starts a second sudo, which starts the command.
 */
function onlyWaits(p: HiddenProcess, me: number): boolean {
  if (p.name === "sudo") return p.uid === me && !!p.kin?.children;
  if (p.name === "unshare" || p.name === "nsenter") return p.uid === 0 && !!p.kin?.children;
  return p.name === "systemd-run" && p.uid === 0 && p.kin?.parent === "sudo" && p.kin.parentUid === me && !p.kin.children;
}

/**
 * Whether a process that hides its open files may be passed over: a kernel thread, or one that carries a listed name and
 * runs as such a service does. A foreign process with a listed name runs in a login session, a container or under the
 * codecast daemon instead. Where the place cannot be read, the name alone is not enough.
 * What somebody starts through an SSH login has its own name and is judged by that.
 */
export function mayPassOver(p: HiddenProcess, me: number, services: Set<string> = SERVICES, own: Set<string> = OWN_BY_NAME): boolean {
  if (p.parent === "2" || (p.name === "kthreadd" && p.parent === "0")) return true;
  if (p.uid === me && own.has(p.name)) return true;
  if (onlyWaits(p, me)) return true;
  const at = lines(p.cgroup ?? "").find((l) => l.startsWith("0::"))?.slice(3) ?? "";
  if (p.uid === 0 && LOGIN.has(p.name) && new RegExp(`^/user\\.slice/user-${me}\\.slice/session-[^/]+\\.scope$`).test(at)) return true;
  if (IN_OWN_UNIT.has(p.name)) return at === IN_OWN_UNIT.get(p.name);
  if (!services.has(p.name)) return false;
  if (at.includes("codecast")) return false;
  return at === "/init.scope" || /^\/system\.slice\/([^/]+\.slice\/)*[^/]+\.service(\/|$)/.test(at) || at.startsWith(`/user.slice/user-${me}.slice/user@${me}.service/`);
}

/**
 * No process has its folder, program, an open file or a loaded file in the copy. Read as this user, never through sudo:
 * a process that hides these is passed over only by mayPassOver; any other keeps the copy, and its name is told.
 */
function requireNothingOpen(tree: string, passOver: (p: HiddenProcess) => boolean): void {
  // A program that is just starting or ending can hide its files for a moment. On a busy machine every other look met
  // one (Jan 1, ct-123397), so the copy is kept only when look after look meets one. Each is a whole new look: what such
  // a program started meanwhile, in the copy perhaps, is not among the processes seen before.
  let why = hiddenNow(tree, passOver);
  for (let n = 0; why && n < 10; n++) {
    Bun.sleepSync(200);
    why = hiddenNow(tree, passOver);
  }
  if (why) stays(why, "process");
}

/** One look at all processes: refuses for one that has the copy open, and returns why one that hides its files keeps it, if any. */
function hiddenNow(tree: string, passOver: (p: HiddenProcess) => boolean): string | undefined {
  const inside = (at: string) => at === tree || at.startsWith(`${tree}/`) || at === `${tree} (deleted)`;
  const pids = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d));
  const open = (file: string) => { try { return fs.readFileSync(file, "utf-8"); } catch { return ""; } };
  const uidOf = (status: string | null) => { const uid = /^Uid:\s+(\d+)/m.exec(status ?? "")?.[1]; return uid ? Number(uid) : null; };
  const nameOf = (stat: string) => stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
  const parentOf = (stat: string) => stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1];
  // Only children in `pids` count, since those are looked at as well; a younger one is not.
  const kinOf = (pid: string, parent: string): HiddenProcess["kin"] => ({
    parent: nameOf(open(`/proc/${parent}/stat`)),
    parentUid: uidOf(open(`/proc/${parent}/status`)),
    children: pids.map((d) => open(`/proc/${d}/stat`)).filter((stat) => stat && parentOf(stat) === pid).length,
  });
  /** Why this process keeps the copy for now, or undefined. */
  const hides = (pid: string): string | undefined => {
    const at = `/proc/${pid}`;
    let hidden = false;
    const read = <T>(what: () => T): T | null => {
      try { return what(); } catch (err) {
        if (code(err) === "EACCES" || code(err) === "EPERM") hidden = true;
        else if (!gone(err)) throw err;
        return null;
      }
    };
    const links = ["cwd", "root", "exe", ...(read(() => fs.readdirSync(`${at}/fd`)) ?? []).map((fd) => `fd/${fd}`)];
    if (links.some((l) => inside(read(() => fs.readlinkSync(`${at}/${l}`)) ?? "")) || read(() => fs.readFileSync(`${at}/maps`, "utf-8"))?.includes(`${tree}/`)) stays("a process has it open", "else");
    if (!hidden) return;
    // Everybody may read this file: "pid (name) state parent ...". Kernel threads are children of process 2.
    const stat = read(() => fs.readFileSync(`${at}/stat`, "utf-8"));
    if (stat === null) return fs.existsSync(at) ? `process ${pid} cannot be read` : undefined;
    const [state, parent, ...more] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // One that ended and waits for its parent hides its files as well, and has none. The count is of its threads, which
    // can outlive the first one.
    if (state === "Z" && Number(more[15]) <= 1) return;
    const name = nameOf(stat);
    const uid = uidOf(read(() => fs.readFileSync(`${at}/status`, "utf-8")));
    const p = { name, parent, uid, cgroup: read(() => fs.readFileSync(`${at}/cgroup`, "utf-8")), ...(WAITERS.has(name) ? { kin: kinOf(pid, parent) } : {}) };
    // One that ended while it was read has nothing open.
    if (!passOver(p) && fs.existsSync(at)) return `process ${pid} (${name.replace(/[^\x20-\x7e]/g, "?")}) cannot be read and is not on the list of system services`;
  };
  // To the end, though one hides: another that has the copy open settles it.
  let why: string | undefined;
  for (const pid of pids) why = hides(pid) ?? why;
  // A machine can hide other users' processes altogether; then the first one is missing, and what was seen is not all.
  if (!pids.includes(String(process.pid)) || !pids.includes("1")) stays("the processes of this machine cannot be read");
  return why;
}

export type OwnCopyResult = { removed: true; line: string } | { removed: false; why: string; partly?: true; again?: Again };

/** Removes the copy `record` marks, for the run that made it, on one of `machines`. See the top of this file for when it stays. */
export async function removeOwnCopy(record: string, runId: string, machines: readonly string[], deps: { machine?: () => string | null; reservedFor?: (machine: string) => string | null; nothingOpen?: (tree: string) => void; passOver?: (p: HiddenProcess) => boolean; /** A second try: look at the processes before the slow look at the files as well. */ secondTry?: boolean; /** Called right before git starts to remove. */ begins?: () => void } = {}): Promise<OwnCopyResult> {
  let done: OwnCopyResult | undefined;
  try {
    const machine = (deps.machine ?? thisMachine)();
    if (!machine || !machines.includes(machine)) return { removed: false, why: "a run removes no copy on this machine" };
    const requireNotReserved = () => {
      const purpose = (deps.reservedFor ?? reservedFor)(machine);
      if (purpose && FOR_RECORDS.test(purpose)) stays(`this machine is reserved: ${purpose}`);
    };
    requireNotReserved();
    if (!fs.existsSync(record)) stays("no run left a marker for it");
    const marker = readMarker(record);
    const { tree, repo } = marker;
    const [root, name] = [path.dirname(repo), path.basename(tree)];
    // A run started from a worktree keeps its copy under that one.
    const under = path.dirname(path.dirname(path.dirname(tree)));
    if (tree !== path.join(under, WORKTREES_DIR, name)) stays("it is not where cast keeps its worktrees");
    if (under !== root && (line(under, "rev-parse", "--show-toplevel") !== under || line(under, "rev-parse", "--path-format=absolute", "--git-common-dir") !== repo)) stays("it is not where cast keeps its worktrees");
    // Refused while another operation on this workspace runs; then the copy stays.
    return await withWorkspaceOperation(under, name, async () => (done = remove()));

    function remove(): OwnCopyResult {
      // Everything but the open files, and what of it must be the same at the end.
      const look = () => {
        const admin = requireOwn(marker, runId);
        const held = heldBesidesHost(tree);
        if (held) stays(held);
        requireNoSession(tree);
        requireNothingHidden(tree, admin);
        const head = line(tree, "rev-parse", "--verify", "HEAD^{commit}");
        const logs = requireNothingWritten(tree, root, marker, stoodOn(admin, head));
        if (fs.readFileSync(record, "utf-8") !== JSON.stringify(marker)) stays("its marker changed meanwhile");
        return { admin, logs, head, stood: fs.readFileSync(path.join(admin, "logs", "HEAD"), "utf-8") };
      };
      const nothingOpen = deps.nothingOpen ?? ((at: string) => requireNothingOpen(at, deps.passOver ?? ((p) => mayPassOver(p, os.userInfo().uid))));
      if (deps.secondTry) nothingOpen(tree);
      const first = look();
      const { head } = first;
      requireCommitsOnGithub(marker, first.admin, head);
      const size = run("du", ["-sk", tree]).stdout.split("\t")[0];
      // The logs, and later cast's record of the workspace, which would make the next copy of this name read as somebody
      // else's. One folder per copy, however often its removal is tried.
      const beside = `${record}.${marker.at.replace(/[^0-9TZ]/g, "-")}`;
      fs.mkdirSync(beside, { recursive: true });
      for (const log of first.logs) fs.copyFileSync(path.join(tree, log), path.join(beside, path.basename(log)));

      nothingOpen(tree);
      requireNotReserved();
      // Again, since something that ended meanwhile may have written there: git refuses for a changed or untracked file,
      // but an ignored one would go without a word.
      const last = look();
      if (last.head !== head || last.stood !== first.stood) stays("its commit changed meanwhile");
      if (last.logs.join() !== first.logs.join() || last.logs.some((log) => !fs.readFileSync(path.join(tree, log)).equals(fs.readFileSync(path.join(beside, path.basename(log)))))) stays("its setup log changed meanwhile");
      // That look took a while, and this one is short.
      nothingOpen(tree);
      // Nothing cuts this short: half a copy is worse than a slow one. git refuses with 128 before it removes anything;
      // whatever else it ends with, it had begun.
      deps.begins?.();
      let how: string;
      try {
        const r = run("git", ["-C", repo, "-c", "core.hooksPath=/dev/null", "worktree", "remove", tree], { timeout: 0, ok: Array.from({ length: 256 }, (_, n) => n) });
        how = r.status === 0 ? "" : r.stderr.trim().split("\n").pop() || `git ended with ${r.status}`;
        if (r.status === 128) stays(`git refused: ${how}`);
      } catch (err) {
        if (err instanceof Stays && err.message.startsWith("git refused")) throw err;
        how = (err as Error).message;
      }
      if (how) return { removed: false, partly: true, why: `The removal of the run's own copy ${tree} at ${head} began and did not finish: ${how}.` };
      // The copy is gone: whatever fails from here on is said beside that, never instead of it.
      let left = "";
      try {
        if (fs.existsSync(castRecord(tree))) fs.renameSync(castRecord(tree), path.join(beside, "workspace"));
        fs.renameSync(record, path.join(beside, "marker.json"));
      } catch (err) { left = `; its records stay where they are: ${(err as Error).message}`; }
      return { removed: true, line: `Removed the run's own copy ${tree} at ${head}, ${Math.round(Number(size) / 1024)} MB, ${new Date().toISOString()}${left}.` };
    }
  } catch (err) {
    // What was done stands, even where giving the lock back failed.
    if (done) return done;
    // What threw without being a refusal, as the lock another operation holds, is no finding about the copy.
    const again = err instanceof Stays ? err.again : "else";
    return { removed: false, why: (err as Error).message, ...(again ? { again } : {}) };
  }
}
