/**
 * A run removes the copy of the repository it made itself, on a machine whose hold keeps every worktree (treePolicy.ts).
 * The hold refuses `cast ws destroy`; this is the one exception to it (ct-120191), and only while every condition here
 * is shown to be true. Whatever is not, or cannot be read, means the copy stays:
 *
 *   - this machine is one the caller names, by device id, and it is not reserved for records. No hold names the copy
 *     itself: this is an exception to a hold on the whole machine only
 *   - the marker written when the copy was made names this run, this folder and this very checkout
 *   - git has no change and no untracked file there, and every file it ignores is known to be rebuildable (packages, and
 *     what a build writes) or is the same in the main checkout, as the env files cast copied in are. Recordings, results,
 *     dumps and whatever kind of file comes next are not. The setup log cast wrote there is copied beside the marker first
 *   - git hides nothing there but files its sparse-checkout leaves out one by one, and those are not on disk
 *   - each commit the copy ever stood on is on GitHub, asked now; a local branch is not enough. No stash was made there
 *   - cast has a record of it, and no session worked in it
 *   - no process has anything open in it, and after that look nothing above has changed. A system service whose files
 *     only root may see is passed over by its name and the place it runs in (mayPassOver)
 *
 * Then a plain `git worktree remove`. Its branch stays.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** System services whose open files this user may not read, as the line machines run them, by the 15 letters the kernel keeps. */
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
export function markOwnCopy(record: string, copy: { run: string; tree: string }): void {
  const tree = fs.realpathSync(copy.tree);
  writeMarker(record, {
    run: copy.run, tree, id: folderId(tree),
    repo: line(tree, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    at: new Date().toISOString(),
  });
}

/** This machine's device id as cast recorded it (remote/device.ts), or null where that does not name this hardware. */
function thisMachine(): string | null {
  if (process.platform !== "linux") return null;
  const binding = JSON.parse(fs.readFileSync(castFile(".device_binding.json"), "utf-8")) as { hw?: string; id?: string };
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

/** Whether both paths are plain files, no links, with the same bytes. */
function sameFile(a: string, b: string): boolean {
  const [x, y] = [a, b].map((p) => fs.lstatSync(p, { throwIfNoEntry: false }));
  return !!x?.isFile() && !!y?.isFile() && x.size === y.size && fs.readFileSync(a).equals(fs.readFileSync(b));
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

/** Returns the setup logs, the one thing besides packages and build output that may be there; `main` holds what may be there as a copy. */
function requireNothingWritten(tree: string, main: string): string[] {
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
  const only = unknown.filter((rel) => !sameFile(path.join(tree, rel), path.join(main, rel)));
  if (only.length) stays(`it holds ${only.length} ignored ${only.length === 1 ? "file" : "files"} not known to be rebuildable, the first is ${only[0]}`);
  return logs;
}

/** Every commit the copy ever stood on is on GitHub, and no stash was made on one. */
function requireCommitsOnGithub(marker: CopyMarker, admin: string, head: string): void {
  const reflog = (file: string) => lines(fs.readFileSync(file, "utf-8")).flatMap((l) => l.split(" ", 2));
  const stood = new Set([head, ...reflog(path.join(admin, "logs", "HEAD"))].filter((c) => !/^0+$/.test(c)));
  if ([...stood].some((c) => !SHA.test(c))) stays("git's record of its commits cannot be read");
  // A stash's first parent is the commit it was made on.
  if (run("git", ["-C", marker.repo, "rev-parse", "--verify", "-q", "refs/stash"], { ok: [0, 1] }).stdout.trim()) {
    if (lines(git(marker.repo, "log", "-g", "--format=%P", "refs/stash", "--")).some((parents) => stood.has(parents.split(" ")[0]))) stays("a stash was made on a commit it stood on");
  }
  // Both as configured and as git resolves it.
  if (![line(marker.repo, "config", "--get", "remote.origin.url"), line(marker.repo, "ls-remote", "--get-url", "origin")].every((u) => GITHUB.test(u))) stays("its origin is not GitHub");
  const tips = lines(git(marker.repo, "ls-remote", "origin")).map((l) => l.split("\t")[0]);
  const known = run("git", ["-C", marker.repo, "cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: `${[...new Set(tips)].join("\n")}\n` }).stdout;
  const there = lines(known).filter((l) => l.endsWith(" commit") || l.endsWith(" tag")).map((l) => l.split(" ")[0]);
  if (!there.length) stays("GitHub has no commit this repository knows");
  const only = [...stood].find((c) => run("git", ["-C", marker.repo, "rev-list", "-1", "--stdin"], { input: `${c}\n${there.map((t) => `^${t}`).join("\n")}\n` }).stdout.trim());
  if (only) stays(`its commit ${only.slice(0, 12)} is not on GitHub`);
}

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

export type OwnCopyResult = { removed: true; line: string } | { removed: false; why: string; partly?: true };

/** Removes the copy `record` marks, for the run that made it, on one of `machines`. See the top of this file for when it stays. */
export function removeOwnCopy(record: string, runId: string, machines: readonly string[], deps: { machine?: () => string | null; reservedFor?: (machine: string) => string | null; nothingOpen?: (tree: string) => void; passOver?: (p: HiddenProcess) => boolean } = {}): OwnCopyResult {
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
    // Everything but the open files, and what of it must be the same at the end.
    const look = () => {
      const admin = requireOwn(marker, runId);
      requireNoHoldOnIt(tree);
      requireNoSession(tree);
      requireNothingHidden(tree, admin);
      const logs = requireNothingWritten(tree, path.dirname(repo));
      if (fs.readFileSync(record, "utf-8") !== JSON.stringify(marker)) stays("its marker changed meanwhile");
      return { admin, logs, head: line(tree, "rev-parse", "--verify", "HEAD^{commit}"), stood: fs.readFileSync(path.join(admin, "logs", "HEAD"), "utf-8") };
    };
    const first = look();
    const { head } = first;
    requireCommitsOnGithub(marker, first.admin, head);
    const size = run("du", ["-sk", tree]).stdout.split("\t")[0];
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
    if (last.head !== head || last.stood !== first.stood) stays("its commit changed meanwhile");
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
    if (how) return { removed: false, partly: true, why: `The removal of the run's own copy ${tree} at ${head} began and did not finish: ${how}.` };
    // The copy is gone: whatever fails from here on is said beside that, never instead of it.
    let left = "";
    try {
      if (fs.existsSync(castRecord(tree))) fs.renameSync(castRecord(tree), path.join(beside, "workspace"));
      fs.renameSync(record, path.join(beside, "marker.json"));
    } catch (err) { left = `; its records stay where they are: ${(err as Error).message}`; }
    return { removed: true, line: `Removed the run's own copy ${tree} at ${head}, ${Math.round(Number(size) / 1024)} MB, ${new Date().toISOString()}${left}.` };
  } catch (err) {
    return { removed: false, why: (err as Error).message };
  }
}
