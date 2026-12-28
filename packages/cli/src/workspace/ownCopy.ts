/**
 * A run removes a copy of the repository it made itself, on a machine whose hold keeps every worktree (treePolicy.ts).
 * The hold refuses `cast ws destroy`; this is the one exception to it (ct-120026), and only while every condition here
 * is shown to be true. Whatever is not, or cannot be read, means the copy stays:
 *
 *   - this machine is on the list below, by device id, and nobody has reserved it since; the machines reserved for
 *     records are not on it. No hold names the copy itself: this
 *     is an exception to a hold on the whole machine only
 *   - the marker written when the copy was made names this run, this folder and this very checkout
 *   - git has no change and no untracked file there, and every file it ignores is known to be rebuildable: packages, and
 *     what a build writes. Recordings, results, dumps and whatever kind of file comes next are not. The setup log cast
 *     wrote there is copied beside the marker first
 *   - each commit the copy ever stood on is on GitHub, asked now, or is one the run may stand on besides: a commit of
 *     the run's own branch in this repository, or one the run made in the copy and wrote into the marker
 *   - its last commit has a name of its own, refs/codecast/kept/<run>-<copy>-<commit>, which nothing removes, and so has
 *     any other commit the run made there that would have none
 *   - no process has anything open in it, and after that look nothing above has changed. A system service whose files only root may see is passed over by
 *     its name and the place it runs in (mayPassOver)
 *
 * Then a plain `git worktree remove`, and the local branch the run made for the copy when it is still at that commit.
 *
 * Where no hold refuses `cast ws destroy`, that command removes the copy, and mayLetGo is asked first (ct-120471).
 *
 * Only node's own modules, so a flow's script can run this file by itself, as the default branch has it:
 *   ownCopy.ts mark   --record <file> --run <id> --tree <path> [--branch <name>] [--run-branch <name>]
 *   ownCopy.ts made   --record <file> --run <id> <commit>...
 *   ownCopy.ts check  --record <file> --run <id>
 *   ownCopy.ts remove --record <file> --run <id>
 * `check` says "may go" and exits 0, or says why the copy stays and exits 1. `remove` exits 0 with one line on what was removed, 1
 * with why the copy stays, and 3 when git stopped halfway.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Where a run may do this, by device id. A machine that is not named here keeps every copy. */
const MACHINES = ["39fb0c61ff273cac"];
export const KEPT_COPY_REF_PREFIX = "refs/codecast/kept/";
/** System services whose open files this user may not read, as Linux B runs them, by the 15 letters the kernel keeps. */
const SERVICES = new Set([
  "(sd-pam)", "ModemManager", "acpid", "agetty", "amazon-ssm-agen", "chronyd", "cron", "dbus-daemon", "fwupd", "irqbalance", "multipathd",
  "networkd-dispat", "polkitd", "postgres", "rsyslogd", "snapd", "sshd", "systemd", "systemd-journal", "systemd-logind", "systemd-network",
  "systemd-resolve", "systemd-udevd", "udisksd", "unattended-upgr",
]);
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
const SETUP_LOGS = ".codecast/logs/";

export interface CopyMarker {
  run: string;
  tree: string;
  /** The checkout's folder as the file system knows it, so one made later at the same path is another. */
  id: string;
  repo: string;
  branch?: { name: string; at: string };
  runBranch?: string;
  /** Commits the run made in the copy, such as the change moved onto the newest main. */
  made: string[];
  at: string;
}

const home = () => process.env.HOME || os.homedir();
/** cast's own folder, found as cast finds it (config/configDir.ts). */
const castFile = (name: string) => path.join(process.env.CODECAST_DIR || path.join(home(), ".codecast"), name);

class Stays extends Error {}
const stays = (why: string): never => { throw new Stays(why); };

function run(cmd: string, args: string[], opts: { input?: string; ok?: number[]; timeout?: number } = {}): { status: number; stdout: string; stderr: string } {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|NAMESPACE)$/.test(k)));
  const r = spawnSync(cmd, args, { cwd: "/", encoding: "utf-8", input: opts.input, timeout: opts.timeout ?? 120_000, maxBuffer: 1 << 28, env: { ...env, LC_ALL: "C", CODECAST_NO_AUTO_UPDATE: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" } });
  if (r.error || r.status === null) return stays(`${cmd} ${args.find((a) => /^[a-z]/.test(a)) ?? ""} gave no answer`);
  if (!(opts.ok ?? [0]).includes(r.status)) return stays(`${cmd} failed: ${r.stderr.trim().split("\n").pop()}`);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const git = (at: string, ...args: string[]) => run("git", ["-C", at, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args]).stdout;
const line = (at: string, ...args: string[]) => git(at, ...args).trim();
const lines = (text: string) => text.split("\n").filter(Boolean);

function folderId(tree: string): string {
  const st = fs.lstatSync(tree, { bigint: true });
  if (!st.isDirectory()) return stays("its path is not a folder");
  return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}

const readMarker = (record: string) => JSON.parse(fs.readFileSync(record, "utf-8")) as CopyMarker;
function writeMarker(record: string, marker: CopyMarker): void {
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(`${record}.new`, JSON.stringify(marker));
  fs.renameSync(`${record}.new`, record);
}

/** Written by the run that made the copy, right when it did. */
export function markOwnCopy(record: string, copy: { run: string; tree: string; branch?: string; runBranch?: string }): void {
  const tree = fs.realpathSync(copy.tree);
  writeMarker(record, {
    run: copy.run, tree, id: folderId(tree),
    repo: line(tree, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    ...(copy.branch ? { branch: { name: copy.branch, at: line(tree, "rev-parse", "--verify", `refs/heads/${copy.branch}`) } } : {}),
    ...(copy.runBranch ? { runBranch: copy.runBranch } : {}),
    made: [], at: new Date().toISOString(),
  });
}

/** Written by the run when it makes commits in the copy. Another run's marker is not this one's to add to. */
export function noteOwnCommits(record: string, runId: string, commits: string[]): void {
  const marker = readMarker(record);
  if (marker.run !== runId) return;
  writeMarker(record, { ...marker, made: [...new Set([...marker.made, ...commits.filter((c) => SHA.test(c))])] });
}

/** This machine's device id as cast recorded it (remote/device.ts), or null where that does not name this hardware. */
function thisMachine(): string | null {
  if (process.platform !== "linux") return null;
  const binding = JSON.parse(fs.readFileSync(castFile(".device_binding.json"), "utf-8")) as { hw?: string; id?: string };
  return binding.hw && binding.hw === fs.readFileSync("/etc/machine-id", "utf-8").trim() ? binding.id ?? null : null;
}

/**
 * The purpose somebody reserved this machine for, or null. Read from cast's list of machines, by device id. `machine`,
 * when given, must be the one cast says this is.
 */
function reservedFor(machine?: string): string | null {
  const list = JSON.parse(run("cast", ["devices", "ls", "--json"]).stdout) as { this_device?: string; devices?: Array<{ device_id?: string; reserved_for?: string | null }> };
  const row = list.this_device ? list.devices?.find((d) => d.device_id === list.this_device) : undefined;
  if (!row || (machine !== undefined && machine !== list.this_device)) return stays("cast's list of machines does not name this one");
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

/** The machine's hold list (treePolicy.ts, which this file cannot import): one that names the copy, or anything around or inside it, stands. */
function requireNoHoldOnIt(tree: string): void {
  const only = (v: unknown, keys: string[]) => (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).every((k) => keys.includes(k)) ? v as Record<string, unknown> : stays("the machine's hold list cannot be read"));
  // cast refused because of this list, so one that is missing or holds no machine is not the list cast read.
  const hold = only(only(JSON.parse(fs.readFileSync(castFile("host-trees.json"), "utf-8")), ["archive", "hold"]).hold ?? {}, ["host", "paths"]);
  if (hold.host !== true && !(typeof hold.host === "string" && hold.host.trim())) stays("the machine's hold list does not hold the machine");
  const paths = hold.paths ?? [];
  if (!Array.isArray(paths)) return stays("the machine's hold list cannot be read");
  for (const entry of paths) {
    const at = typeof entry === "string" ? entry : only(entry, ["path", "reason"]).path;
    if (typeof at !== "string") return stays("the machine's hold list cannot be read");
    const full = path.resolve(at.replace(/^~(?=\/|$)/, home()));
    const within = (a: string, b: string) => a === b || a.startsWith(b === "/" ? b : `${b}/`);
    // With the links of whatever part of it exists resolved, as treePolicy.ts does.
    let there = full;
    while (!fs.existsSync(there)) there = path.dirname(there);
    for (const held of [full, path.join(fs.realpathSync(there), path.relative(there, full))]) if (within(tree, held) || within(held, tree)) stays("the machine's hold list names it");
  }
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

/** Returns the setup logs, the one thing besides packages and build output that may be there. */
function requireNothingWritten(tree: string): string[] {
  // Files git was told to look away from would not show as changed.
  if (lines(git(tree, "ls-files", "-v")).some((l) => /^(?:[a-z]|S) /.test(l))) stays("git is told to ignore changes to some of its files");
  // git says no more than the folder's name for a repository that somebody made in an ignored one.
  if (run("find", [tree, "-mindepth", "2", "-name", ".git", "-print", "-quit"]).stdout) stays("another repository lies in it");
  const logs: string[] = [];
  const unknown: string[] = [];
  const list = (rel: string) => fs.readdirSync(path.join(tree, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  /** Every file below, and every link itself, never what a link leads to. */
  const all = (rel: string): string[] => list(rel).flatMap((e) => (e.isDirectory() ? all(`${rel}/${e.name}`) : [`${rel}/${e.name}`]));
  // Packages are folders and links. A file beside them is no package's.
  const packages = (rel: string) => unknown.push(...list(rel).filter((e) => e.isFile() && !/^\.(package-lock\.json|modules\.yaml|yarn-integrity)$/.test(e.name)).map((e) => `${rel}/${e.name}`));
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
  if (unknown.length) stays(`it holds ${unknown.length} ignored ${unknown.length === 1 ? "file" : "files"} not known to be rebuildable, the first is ${unknown[0]}`);
  return logs;
}

/** Every commit the copy ever stood on that none of `elsewhere` holds. Each must be one the run made. */
function requireOnlyMade(marker: CopyMarker, admin: string, head: string, elsewhere: string[]): string[] {
  const reflog = (file: string) => lines(fs.readFileSync(file, "utf-8")).flatMap((l) => l.split(" ", 2));
  const stood = new Set([head, ...reflog(path.join(admin, "logs", "HEAD"))].filter((c) => !/^0+$/.test(c)));
  if ([...stood].some((c) => !SHA.test(c))) stays("git's record of its commits cannot be read");
  const only = [...stood].filter((c) => run("git", ["-C", marker.repo, "rev-list", "-1", "--stdin"], { input: `${c}\n${elsewhere.map((t) => `^${t}`).join("\n")}\n` }).stdout.trim());
  const foreign = only.find((c) => !marker.made.includes(c));
  if (foreign) stays(`its commit ${foreign.slice(0, 12)} is nowhere else`);
  return only;
}

/** Every commit the copy ever stood on is on GitHub or on the run's branch, or is one the run made. Returns those only the copy has. */
function requireCommitsElsewhere(marker: CopyMarker, admin: string, head: string): string[] {
  // Both as configured and as git resolves it.
  if (![line(marker.repo, "config", "--get", "remote.origin.url"), line(marker.repo, "ls-remote", "--get-url", "origin")].every((u) => GITHUB.test(u))) stays("its origin is not GitHub");
  const tips = lines(git(marker.repo, "ls-remote", "origin")).map((l) => l.split("\t")[0]);
  const known = run("git", ["-C", marker.repo, "cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: `${[...new Set(tips)].join("\n")}\n` }).stdout;
  const elsewhere = lines(known).filter((l) => l.endsWith(" commit") || l.endsWith(" tag")).map((l) => l.split(" ")[0]);
  if (!elsewhere.length) stays("GitHub has no commit this repository knows");
  if (marker.runBranch) elsewhere.push(line(marker.repo, "rev-parse", "--verify", `refs/heads/${marker.runBranch}^{commit}`));
  return requireOnlyMade(marker, admin, head, elsewhere);
}

/** What this repository still names when the copy and its branch are gone: every ref but that branch. */
const namedHere = (marker: CopyMarker) => lines(git(marker.repo, "for-each-ref", "--format=%(objecttype) %(objectname) %(refname)")).map((l) => l.split(" "))
  .filter(([type, , ref]) => (type === "commit" || type === "tag") && ref !== `refs/heads/${marker.branch?.name}`).map(([, sha]) => sha);

const code = (err: unknown) => (err as NodeJS.ErrnoException).code;
const gone = (err: unknown) => ["ENOENT", "ESRCH"].includes(code(err) ?? "");

export interface HiddenProcess { name: string; parent: string; uid: number | null; /** /proc/<pid>/cgroup, or null where it cannot be read. */ cgroup: string | null }

/**
 * Whether a process that hides its open files may be passed over: a kernel thread, or one that carries a listed name and
 * runs as such a service does. A foreign process with a listed name runs in a login session, a container or under the
 * codecast daemon instead. Where the place cannot be read, the name alone is not enough.
 * What somebody starts through an SSH login has its own name and is judged by that.
 */
export function mayPassOver(p: HiddenProcess, me: number, services: Set<string> = SERVICES, own: Set<string> = OWN_BY_NAME): boolean {
  if (p.parent === "2" || (p.name === "kthreadd" && p.parent === "0")) return true;
  if (p.uid === me && own.has(p.name)) return true;
  const at = lines(p.cgroup ?? "").find((l) => l.startsWith("0::"))?.slice(3) ?? "";
  if (p.uid === 0 && LOGIN.has(p.name) && new RegExp(`^/user\\.slice/user-${me}\\.slice/session-[^/]+\\.scope$`).test(at)) return true;
  if (!services.has(p.name)) return false;
  if (at.includes("codecast")) return false;
  return at === "/init.scope" || /^\/system\.slice\/([^/]+\.slice\/)*[^/]+\.service(\/|$)/.test(at) || at.startsWith(`/user.slice/user-${me}.slice/user@${me}.service/`);
}

/**
 * No process has its folder, program, an open file or a loaded file in the copy. Read as this user, never through sudo:
 * a process that hides these is passed over only by mayPassOver; any other keeps the copy, and its name is told.
 */
function requireNothingOpen(tree: string, passOver: (p: HiddenProcess) => boolean): void {
  const inside = (at: string) => at === tree || at.startsWith(`${tree}/`) || at === `${tree} (deleted)`;
  const pids = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d));
  // A machine can hide other users' processes altogether; then the first one is missing.
  if (!pids.includes(String(process.pid)) || !pids.includes("1")) stays("the processes of this machine cannot be read");
  for (const pid of pids) {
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
    if (links.some((l) => inside(read(() => fs.readlinkSync(`${at}/${l}`)) ?? "")) || read(() => fs.readFileSync(`${at}/maps`, "utf-8"))?.includes(`${tree}/`)) stays("a process has it open");
    if (!hidden) continue;
    // Everybody may read this file: "pid (name) state parent ...". Kernel threads are children of process 2.
    const stat = read(() => fs.readFileSync(`${at}/stat`, "utf-8"));
    if (stat === null) { if (fs.existsSync(at)) stays(`process ${pid} cannot be read`); continue; }
    const [state, parent, ...more] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // One that ended and waits for its parent hides its files as well, and has none. The count is of its threads, which
    // can outlive the first one.
    if (state === "Z" && Number(more[15]) <= 1) continue;
    const name = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
    const uid = /^Uid:\s+(\d+)/m.exec(read(() => fs.readFileSync(`${at}/status`, "utf-8")) ?? "")?.[1];
    const p = { name, parent, uid: uid ? Number(uid) : null, cgroup: read(() => fs.readFileSync(`${at}/cgroup`, "utf-8")) };
    // One that ended while it was read has nothing open.
    if (!passOver(p) && fs.existsSync(at)) stays(`process ${pid} (${name.replace(/[^\x20-\x7e]/g, "?")}) cannot be read and is not on the list of system services`);
  }
}

/** Gives a commit of the copy a name of its own, and proves the name is there. A name taken by another commit is left. */
function keepCommit(marker: CopyMarker, head: string): string {
  const ref = `${KEPT_COPY_REF_PREFIX}${`${marker.run}-${path.basename(marker.tree)}`.replace(/[^A-Za-z0-9_-]+/g, "-")}-${head.slice(0, 12)}`;
  run("git", ["-C", marker.repo, "update-ref", ref, head, "0".repeat(40)], { ok: [0, 1, 128] });
  const at = run("git", ["-C", marker.repo, "rev-parse", "--verify", "-q", ref], { ok: [0, 1] }).stdout.trim();
  if (at !== head) stays(at ? `the name that would keep its commit points elsewhere (${ref})` : `its commit could not be given a name (${ref})`);
  return ref;
}

/**
 * Whether the run may let `cast ws destroy` take the copy `record` marks: null when it may, else why the copy stays. That
 * command keeps uncommitted files, commits of HEAD that no remote has, a copy a process works in and what a hold names. It
 * asks nobody whose copy it is, does not look at commits only the reflog has, and only warns about files git ignores.
 * Works on every system, since it reads no other process. Asked with the copy as the run left it: once it is moved to
 * another commit, git may have written over a file it ignores.
 */
export function mayLetGo(record: string, runId: string, deps: { reservedFor?: () => string | null } = {}): string | null {
  try {
    if (!fs.existsSync(record)) stays("no run left a marker for it");
    const marker = readMarker(record);
    const purpose = (deps.reservedFor ?? reservedFor)();
    if (purpose && FOR_RECORDS.test(purpose)) stays(`this machine is reserved: ${purpose}`);
    const admin = requireOwn(marker, runId);
    requireNoSession(marker.tree);
    requireOnlyMade(marker, admin, line(marker.tree, "rev-parse", "--verify", "HEAD^{commit}"), namedHere(marker));
    // Last, since cast ws destroy does not look for these again.
    requireNothingWritten(marker.tree);
    return null;
  } catch (err) {
    return (err as Error).message || "it could not be judged";
  }
}

export type OwnCopyResult = { removed: true; line: string } | { removed: false; why: string; partly?: true };

/** Removes the copy `record` marks, for the run that made it. See the top of this file for when it stays. */
export function removeOwnCopy(record: string, runId: string, deps: { machine?: () => string | null; reservedFor?: (machine: string) => string | null; nothingOpen?: (tree: string) => void; passOver?: (p: HiddenProcess) => boolean } = {}): OwnCopyResult {
  try {
    const machine = (deps.machine ?? thisMachine)();
    if (!machine || !MACHINES.includes(machine)) return { removed: false, why: "a run removes no copy on this machine" };
    const requireNotReserved = () => {
      const purpose = (deps.reservedFor ?? reservedFor)(machine);
      if (purpose) stays(`this machine is reserved: ${purpose}`);
    };
    requireNotReserved();
    if (!fs.existsSync(record)) stays("no run left a marker for it");
    const marker = readMarker(record);
    const { tree, repo, branch } = marker;
    // Everything but the open files, and what of it must be the same at the end.
    const look = () => {
      const admin = requireOwn(marker, runId);
      requireNoHoldOnIt(tree);
      requireNoSession(tree);
      const logs = requireNothingWritten(tree);
      const runBranchAt = marker.runBranch ? line(repo, "rev-parse", "--verify", `refs/heads/${marker.runBranch}`) : "";
      if (fs.readFileSync(record, "utf-8") !== JSON.stringify(marker)) stays("its marker changed meanwhile");
      return { admin, logs, runBranchAt, head: line(tree, "rev-parse", "--verify", "HEAD^{commit}"), stood: fs.readFileSync(path.join(admin, "logs", "HEAD"), "utf-8") };
    };
    const first = look();
    const { head } = first;
    const only = requireCommitsElsewhere(marker, first.admin, head);
    const size = run("du", ["-sk", tree]).stdout.split("\t")[0];
    const kept = keepCommit(marker, head);
    // A rebase that was given up leaves commits its last one does not hold.
    for (const tip of only.length ? lines(git(repo, "merge-base", "--independent", head, ...only)) : []) keepCommit(marker, tip);

    // The logs, and later cast's record of the workspace, which would make the next copy of this name read as somebody
    // else's. One folder per copy, however often its removal is tried.
    const beside = `${record}.${marker.at.replace(/[^0-9TZ]/g, "-")}`;
    fs.mkdirSync(beside, { recursive: true });
    for (const log of first.logs) fs.copyFileSync(path.join(tree, log), path.join(beside, path.basename(log)));

    const nothingOpen = deps.nothingOpen ?? ((at: string) => requireNothingOpen(at, deps.passOver ?? ((p) => mayPassOver(p, os.userInfo().uid))));
    nothingOpen(tree);
    requireNotReserved();
    // Again, since something that ended meanwhile may have written there: git refuses for a changed or untracked file,
    // but an ignored one would go without a word.
    const last = look();
    if (last.head !== head || last.stood !== first.stood || last.runBranchAt !== first.runBranchAt) stays("its commit changed meanwhile");
    if (last.logs.join() !== first.logs.join() || last.logs.some((log) => !fs.readFileSync(path.join(tree, log)).equals(fs.readFileSync(path.join(beside, path.basename(log)))))) stays("its setup log changed meanwhile");
    // That look took a while, and this one is short.
    nothingOpen(tree);
    // Nothing cuts this short: half a copy is worse than a slow one. git refuses with 128 before it removes anything;
    // whatever else it ends with, it had begun.
    let how: string;
    try {
      const r = run("git", ["-C", repo, "-c", "core.hooksPath=/dev/null", "worktree", "remove", tree], { timeout: 0, ok: Array.from({ length: 256 }, (_, n) => n) });
      how = r.status === 0 ? "" : r.stderr.trim().split("\n").pop() || `git ended with ${r.status}`;
      if (r.status === 128) stays(`git refused: ${how}`);
    } catch (err) {
      if (err instanceof Stays && err.message.startsWith("git refused")) throw err;
      how = (err as Error).message;
    }
    if (how) return { removed: false, partly: true, why: `The removal of the run's own copy ${tree} at ${head} began and did not finish: ${how}. Its commit is kept as ${kept}.` };
    // The copy is gone: whatever fails from here on is said beside that, never instead of it.
    let left = "";
    try {
      if (fs.existsSync(castRecord(tree))) fs.renameSync(castRecord(tree), path.join(beside, "workspace"));
      fs.renameSync(record, path.join(beside, "marker.json"));
    } catch (err) { left = `; its records stay where they are: ${(err as Error).message}`; }
    if (branch) {
      try {
        const was = new Set(lines(fs.readFileSync(path.join(repo, "logs", "refs", "heads", branch.name), "utf-8")).map((l) => l.split(" ")[1]));
        if (was.size !== 1 || !was.has(branch.at)) stays("it moved");
        if (lines(git(repo, "worktree", "list", "--porcelain")).includes(`branch refs/heads/${branch.name}`)) stays("it is checked out");
        git(repo, "update-ref", "-d", `refs/heads/${branch.name}`, branch.at);
      } catch (err) { left += `; its branch ${branch.name} stays: ${(err as Error).message}`; }
    }
    return { removed: true, line: `Removed the run's own copy ${tree} at ${head}, ${Math.round(Number(size) / 1024)} MB, ${new Date().toISOString()}; its commit is kept as ${kept}${left}.` };
  } catch (err) {
    return { removed: false, why: (err as Error).message };
  }
}

// By name and not import.meta.main, which is true for every file of the compiled CLI.
if (path.basename(process.argv[1] ?? "") === "ownCopy.ts") {
  const [verb, ...rest] = process.argv.slice(2);
  const opts: Record<string, string> = {};
  const more: string[] = [];
  while (rest.length) { const a = rest.shift()!; if (a.startsWith("--")) opts[a.slice(2)] = rest.shift() ?? ""; else more.push(a); }
  if (!opts.record) { console.error("ownCopy: --record is missing"); process.exit(2); }
  if (verb === "mark") markOwnCopy(opts.record, { run: opts.run, tree: opts.tree, branch: opts.branch, runBranch: opts["run-branch"] });
  else if (verb === "made") noteOwnCommits(opts.record, opts.run, more);
  else if (verb === "check") {
    const why = mayLetGo(opts.record, opts.run);
    console.log(why ?? "may go");
    process.exitCode = why === null ? 0 : 1;
  } else if (verb === "remove") {
    const r = removeOwnCopy(opts.record, opts.run);
    console.log(r.removed ? r.line : r.why);
    process.exitCode = r.removed ? 0 : r.partly ? 3 : 1;
  } else { console.error("ownCopy: mark, made, check or remove"); process.exitCode = 2; }
}
