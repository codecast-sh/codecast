// One `ps` snapshot of the whole process table, plus the pure tree walks built
// on it: descendants of a pid, and the "stale tmux server generation" detector
// that `cast doctor` runs.
//
// Why stale generations matter: when the default tmux socket file is replaced
// (the server wedged and a client unlinked it, /tmp was swept, a crashed
// respawn), the old server keeps running unreachable and holds every pane and
// agent process of its generation. `tmux list-sessions` only talks to the
// socket's current owner, so the fleet is invisible — and the daemon re-resumes
// the same session ids on the new server, doubling every agent. Seen twice
// (2026-08-14: 165 orphan claudes / 56GB; 2026-08-20: 290 processes, 10 orphan
// teammates / 5GB plus 267 idle login shells pushing `ps aux` past 20s).

import * as fs from "node:fs";
import { execFileAsync, execFileSync } from "./proc.js";
import { TTY_TOKEN, noTerminal } from "./psTerminal.js";
import { agentBinaryFromPsRow, isRecognizedAgentComm } from "./sessionProcessMatcher.js";
import { isTmuxServerProcess } from "./tmuxServerProcess.js";
import { isSharedCodexServer } from "./codexSharedServer.js";
import { tmuxRunAsync } from "./tmux.js";
import { CLAUDE_VERSIONED_BINARY_RE } from "./stableClaudeBinary.js";

/** One process, as `ps` reported it.
 *
 *  `uid` is the owning user, absent when the table was parsed from output that
 *  did not carry the column. A kill decision treats absent as "not mine".
 *
 *  `startedAt` and `capturedAtMs` are the process IDENTITY, and they are what
 *  makes a delayed SIGKILL safe: a pid alone is a slot the kernel reuses, so a
 *  pid observed before a grace window and found alive after it may be a
 *  different program by then. Both are absent when the table came from output
 *  without those columns, and every identity check fails closed on absence —
 *  no proof, no hard kill. */
export type ProcRow = {
  pid: number;
  ppid: number;
  uid?: number;
  /** Process group id. Not part of the identity: a process may change its own
   *  group (setsid, `set -m`) at any moment, and is the same process after. */
  pgid?: number;
  /** `ps lstart` with runs of spaces collapsed ("Tue Aug 25 05:04:18 2026").
   *  Compared verbatim, so a locale-dependent parse never decides a kill. */
  startedAt?: string;
  /** Wall clock taken BEFORE the `ps` that produced this row started. A later
   *  stamp would make a pid born during the scan look older than the capture
   *  and defeat the capture-second rule below. */
  capturedAtMs?: number;
  /** The controlling terminal as ps prints it (terminalOfPath), `??`/`?` for
   *  none. A terminal belongs to one session at a time, so a process on a
   *  pane's terminal is in that pane's session whoever its parent is now. */
  tty?: string;
  command: string;
};

// `ps -o lstart=` is five space-separated fields of fixed shape, and it is the
// only column between the numbers and the command line that is not itself a
// number, so it anchors the wide form unambiguously.
const LSTART_RE = "[A-Za-z]{3}\\s+[A-Za-z]{3}\\s+\\d{1,2}\\s+\\d{1,2}:\\d{2}:\\d{2}\\s+\\d{4}";
const WITH_IDENTITY = new RegExp(`^\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(-?\\d+)\\s+(?:(${TTY_TOKEN.source.slice(2, -2)})\\s+)?(${LSTART_RE})\\s+(\\S.*)$`);

// `ps -o command` prints a multi-line command line with its newlines intact,
// so a row can span lines: a line that does not start with a pid continues
// the previous row's command.
//
// Three shapes are accepted, `pid ppid pgid uid [tty] lstart command`, `pid
// ppid uid command` and `pid ppid command`, so a caller that already holds a narrower
// table keeps working. The widest form is tried first: its four leading numbers
// followed by a date would otherwise be read as `pid ppid uid` plus a command
// line beginning with a number and a weekday.
export function parseProcessTable(stdout: string, capturedAtMs?: number): ProcRow[] {
  const procs: ProcRow[] = [];
  for (const line of stdout.split("\n")) {
    // macOS prints the uid of a `nobody` process as -2, so the owner column is
    // signed. Without the sign those rows fell through to the two number shape
    // and carried "-2" into the command text.
    const wide = WITH_IDENTITY.exec(line);
    if (wide) {
      procs.push({
        pid: Number(wide[1]),
        ppid: Number(wide[2]),
        pgid: Number(wide[3]),
        uid: Number(wide[4]),
        // ps pads the day of month, so the same instant can print with one or
        // two inner spaces; collapse them or a re-read would never match.
        startedAt: wide[6].replace(/\s+/g, " "),
        capturedAtMs,
        ...(wide[5] ? { tty: wide[5] } : {}),
        command: wide[7],
      });
      continue;
    }
    const withUid = line.match(/^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(\S.*)$/);
    const m = withUid ?? line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (m) {
      procs.push(
        withUid
          ? { pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), command: m[4] }
          : { pid: Number(m[1]), ppid: Number(m[2]), command: m[3] },
      );
    } else if (procs.length && line.length) {
      procs[procs.length - 1].command += "\n" + line;
    }
  }
  return procs;
}

// The owner column rides along because the daemon's hourly sweep kills stale
// tmux servers unattended, and on a shared box (the EC2 Mac mini, the Linux
// agent hosts) another user's server on the default socket is not ours to touch.
// lstart rides along because killProcessTree escalates to SIGKILL after a
// grace window, and by then a pid is only evidence when its start time still
// agrees (ct-49537).
// The terminal rides along for reapTargets: on macOS as a device number, since
// `tty` names it by searching /dev, which is slow under load (resourceMonitor.ts).
const PS_ARGS = ["-axww", "-o", `pid=,ppid=,pgid=,uid=,${process.platform === "darwin" ? "tdev" : "tty"}=,lstart=,command=`];
// LC_ALL=C because lstart is localized: two captures under different locales
// would print the same instant differently and never compare equal.
const PS_OPTS = {
  encoding: "utf-8" as const,
  maxBuffer: 64 * 1024 * 1024,
  env: { ...process.env, LANG: "C", LC_ALL: "C" },
};

/** How long to wait for `ps`. The default is generous because a doctor sweep
 *  would rather wait than miss an orphan fleet; on this laptop `ps aux` has run
 *  to 26s under load. An interactive caller passes something shorter: an empty
 *  table costs it one sweep, a stall costs the user the whole command. */
const PS_TIMEOUT_MS = 30_000;

export interface ProcessTableOptions {
  /** Milliseconds before `ps` is abandoned and the table comes back empty. */
  timeout?: number;
}

/** The live process table (pid, ppid, full command line). Empty on failure. */
export function snapshotProcessTable(opts: ProcessTableOptions = {}): ProcRow[] {
  // Stamped before the spawn: the capture second a row is judged against must
  // never be later than the scan that produced it.
  const capturedAtMs = Date.now();
  try {
    return parseProcessTable(
      execFileSync("ps", PS_ARGS, { ...PS_OPTS, timeout: opts.timeout ?? PS_TIMEOUT_MS }) as string,
      capturedAtMs,
    );
  } catch {
    return [];
  }
}

/** The same snapshot off the event loop. The daemon uses this one: a `ps` that
 *  runs for seconds under load must never be the thing holding the loop. */
export async function snapshotProcessTableAsync(opts: ProcessTableOptions = {}): Promise<ProcRow[]> {
  const capturedAtMs = Date.now();
  try {
    const { stdout } = await execFileAsync("ps", PS_ARGS, {
      ...PS_OPTS,
      timeout: opts.timeout ?? PS_TIMEOUT_MS,
    });
    return parseProcessTable(String(stdout), capturedAtMs);
  } catch {
    return [];
  }
}

/**
 * Every transitive child of `root` (root excluded), parents before children.
 *
 * A root that is absent from the table, or present twice, yields nothing. A ppid
 * walk only means something while the root is alive in the same snapshot: once
 * it exits its real children reparent to pid 1 and leave the walk, so rows still
 * pointing at the vacated pid are a pid-reuse coincidence and signalling them
 * would hit a stranger's tree.
 */
export function descendantRows(procs: ProcRow[], root: number): ProcRow[] {
  const children = new Map<number, ProcRow[]>();
  let rootRow: ProcRow | undefined;
  let duplicateRoot = false;
  for (const p of procs) {
    if (p.pid === root) {
      duplicateRoot ||= rootRow !== undefined;
      rootRow ??= p;
    }
    const list = children.get(p.ppid);
    if (list) list.push(p);
    else children.set(p.ppid, [p]);
  }
  if (!rootRow || duplicateRoot) return [];
  const out: ProcRow[] = [];
  const seen = new Set<number>([root]);
  const queue = [root];
  while (queue.length) {
    const pid = queue.shift()!;
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

/**
 * Everything process group `group` started: its members, every descendant of
 * one, and every member of a group such a descendant moved into. A group is no
 * fence: a script that turns on job control (`set -m`) or calls setsid puts its
 * children in groups of their own, and a signal to the first group misses them.
 * Read while the tree is still linked; an orphan loses its link once its parent
 * dies. Never `self`, its own group, or init.
 */
export function processGroupTree(procs: ProcRow[], group: number, self = process.pid): ProcRow[] {
  const children = new Map<number, ProcRow[]>();
  const members = new Map<number, ProcRow[]>();
  let selfGroup: number | undefined;
  for (const p of procs) {
    children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
    if (p.pgid !== undefined) members.set(p.pgid, [...(members.get(p.pgid) ?? []), p]);
    if (p.pid === self) selfGroup = p.pgid;
  }
  if (group === selfGroup) return [];
  const found = new Map<number, ProcRow>();
  const groups = new Set([group]);
  const queue = [...(members.get(group) ?? [])];
  while (queue.length) {
    const p = queue.pop()!;
    if (found.has(p.pid) || p.pid === self || p.pid <= 1) continue;
    found.set(p.pid, p);
    queue.push(...(children.get(p.pid) ?? []));
    if (p.pgid !== undefined && p.pgid !== selfGroup && !groups.has(p.pgid)) {
      groups.add(p.pgid);
      queue.push(...(members.get(p.pgid) ?? []));
    }
  }
  return [...found.values()];
}

/** One process as the ancestry walk reads it: its parent, `ps` comm and full command line. */
export type AncestryRow = { ppid: number; comm: string; args: string };

/** The agent client a process is (agentBinaryFromPsRow, or the claude launcher's versioned binary), else null. */
function agentOfRow(row: AncestryRow): string | null {
  return agentBinaryFromPsRow(row.comm, row.args) ?? (CLAUDE_VERSIONED_BINARY_RE.test(row.args.trim().split(/\s+/)[0] ?? "") ? "claude" : null);
}

/**
 * The nearest agent process at or above `from`: the agent whose shell, tool
 * or script this process runs under. The walk ends empty at pid 1, a row it
 * cannot read, a loop, or `stopAt`.
 */
export function agentAncestor(
  from: number,
  rowOf: (pid: number) => AncestryRow | null,
  stopAt?: number | null,
): { pid: number; bin: string; args: string } | null {
  const seen = new Set<number>();
  for (let pid = from; pid > 1 && pid !== stopAt && !seen.has(pid); ) {
    seen.add(pid);
    const row = rowOf(pid);
    if (!row) return null;
    const bin = agentOfRow(row);
    if (bin) return { pid, bin, args: row.args };
    pid = row.ppid;
  }
  return null;
}

/** One `ps -p` row for the ancestry walk; null when the process is gone or ps fails. */
export function psAncestryRow(pid: number): AncestryRow | null {
  try {
    const out = execFileSync("ps", ["-o", "ppid=,comm=,args=", "-p", String(pid)], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }) as string;
    const m = out.trim().match(/^\s*(\d+)\s+(\S+)\s+(.*)$/);
    return m ? { ppid: Number(m[1]), comm: m[2], args: m[3] } : null;
  } catch {
    return null;
  }
}

/** A process's name as ps has it, spaces included (on macOS its full path); null when it is gone or ps fails. Asked for alone, because a row of several columns splits a name at its spaces. */
export function psCommandName(pid: number): string | null {
  try {
    return (execFileSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }) as string).trim() || null;
  } catch {
    return null;
  }
}

/** The agent this command runs under, read from the live process tree; the walk stops at `stopAt`. */
export function findAgentAncestor(stopAt?: number | null): { pid: number; bin: string; args: string } | null {
  return agentAncestor(process.ppid, psAncestryRow, stopAt);
}

/** The session an agent's own command line names (`--session-id`, `--resume`, `--session`, `-s`), else null.
 *  A flag after a bare `--resume` is no id, nor is the sandbox Codex's own `-s` takes. */
export function sessionIdInArgs(args: string): string | null {
  const m = args.match(/(?:--resume|--session(?:-id)?|-s)\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)
    || args.match(/(?:--resume|--session(?:-id)?|-s)\s+(?!(?:workspace-write|danger-full-access)(?:\s|$))([a-z0-9][a-z0-9_-]{9,})/i);
  return m ? m[1]! : null;
}

/** A terminal device path (tmux `#{pane_tty}`) as ps prints it: `tdev`'s
 *  major/minor on macOS, the name under /dev elsewhere. Undefined when the
 *  device is gone. */
export function terminalOfPath(ttyPath: string): string | undefined {
  if (process.platform !== "darwin") return ttyPath.replace(/^\/dev\//, "") || undefined;
  try {
    const rdev = fs.statSync(ttyPath).rdev;
    return `${(rdev >>> 24) & 0xff}/${rdev & 0xffffff}`;
  } catch {
    return undefined;
  }
}

export interface ReapTargetOptions {
  /** Walked from like any root, never signalled: a tmux server the caller
   *  stops itself after its tree is gone. */
  spare?: number[];
  /** Ownership the table cannot show any more: was this process, now outside
   *  the tree, once under one of its members (processLineage.ts)? `table` is
   *  the whole read, by pid (null where a pid appears twice). */
  descendsFrom?: (row: ProcRow, tree: ReadonlyMap<number, ProcRow>, table: ReadonlyMap<number, ProcRow | null>) => boolean;
  /** Terminals the caller owns (its panes', from terminalOfPath), read while
   *  those panes are alive. */
  terminals?: string[];
  selfPid?: number;
  /** Only this user's processes are added by group or lineage. */
  uid?: number;
}

/**
 * Everything a teardown of `roots` must stop, from one table read, deepest
 * first so roots go last.
 *
 * The ppid walk alone misses what left the tree before the kill. Two more
 * rules bring it back, applied until nothing changes:
 *
 * - A process in a group whose leader is in the tree belongs to it. A group's
 *   id cannot be handed out again while any member lives, so the leader's
 *   presence in this same read proves it is the same group. This is the dev
 *   server `next dev` forks: its parent exits, it reparents to pid 1, and it
 *   keeps the group of the shell job that started it.
 * - A process the lineage saw under a member of the tree belongs to it (an
 *   agent's tool shell, orphaned when the agent restarted).
 * - A process on one of the caller's terminals belongs to it. The kernel ties
 *   a terminal to one session, and a pane's terminal to the pane's session for
 *   as long as the pane lives, so this holds after every parent and the group
 *   leader are gone: next-server once `next dev` and its launcher exited.
 *   Whatever detached with setsid has no terminal and is not caught by it.
 *
 * This process, its ancestors and its descendants are never targets, whatever
 * the rules say, and neither is anything on a terminal one of them sits on.
 * Codex's shared server and what runs under it are never targets either: other
 * panes' sessions run through it (isSharedCodexServer). Nor is a tmux server,
 * unless it is a root: an agent that ran the first tmux command on a socket is
 * its parent for a moment, and everything on the socket lives in it.
 */
export function reapTargets(procs: ProcRow[], roots: number[], opts: ReapTargetOptions = {}): { targets: ProcRow[]; tree: Map<number, ProcRow> } {
  const selfPid = opts.selfPid ?? process.pid;
  const byPid = new Map<number, ProcRow | null>();
  for (const p of procs) byPid.set(p.pid, byPid.has(p.pid) ? null : p);
  const children = new Map<number, ProcRow[]>();
  for (const p of procs) {
    if (byPid.get(p.pid) !== p) continue;
    const list = children.get(p.ppid);
    if (list) list.push(p);
    else children.set(p.ppid, [p]);
  }
  // This process and its ancestors stay out of the tree, so neither they nor
  // their groups are ever claimed; the walk passes through the ancestors to
  // reach their other children, and stops at this process.
  const self = new Set<number>();
  for (let pid: number | undefined = selfPid, hops = 0; pid && pid > 1 && hops < 64; hops++) {
    self.add(pid);
    pid = byPid.get(pid)?.ppid;
  }
  const own = new Set<number>([selfPid]);
  for (let queue = [selfPid]; queue.length; ) {
    for (const child of children.get(queue.pop()!) ?? []) {
      if (!own.has(child.pid)) { own.add(child.pid); queue.push(child.pid); }
    }
  }
  const terminals = new Set((opts.terminals ?? []).filter((t) => !noTerminal(t)));
  for (const pid of [...self, ...own]) {
    const tty = byPid.get(pid)?.tty;
    if (tty) terminals.delete(tty);
  }
  const tree = new Map<number, ProcRow>();
  const visited = new Set<number>(own);
  const asked = new Set(roots);
  const add = (row: ProcRow) => {
    if (visited.has(row.pid) || row.pid === selfPid) return;
    visited.add(row.pid);
    if (isSharedCodexServer(row.command) || (!asked.has(row.pid) && isTmuxServerProcess(row))) return;
    if (!self.has(row.pid)) tree.set(row.pid, row);
    for (const child of children.get(row.pid) ?? []) add(child);
  };
  for (const root of roots) {
    const row = byPid.get(root);
    if (row && root > 1) add(row);
  }
  if (tree.size === 0) return { targets: [], tree };

  const mine = (p: ProcRow) => opts.uid === undefined || p.uid === opts.uid;
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of byPid.values()) {
      if (!p || visited.has(p.pid) || self.has(p.pid) || p.pid <= 1 || !mine(p)) continue;
      const groupInTree = p.pgid !== undefined && tree.get(p.pgid)?.pgid === p.pgid;
      const onTerminal = p.tty !== undefined && terminals.has(p.tty);
      if (groupInTree || onTerminal || opts.descendsFrom?.(p, tree, byPid)) {
        add(p);
        grew = true;
      }
    }
  }

  const keep = new Set(opts.spare ?? []);
  const depth = (row: ProcRow) => {
    let d = 0;
    for (let c = tree.get(row.ppid); c && d < 64; c = tree.get(c.ppid)) d++;
    return d;
  };
  const targets = [...tree.values()].filter((p) => !keep.has(p.pid) && p.pid > 1);
  const depths = new Map(targets.map((p) => [p.pid, depth(p)]));
  targets.sort((a, b) => depths.get(b.pid)! - depths.get(a.pid)!);
  return { targets, tree };
}

/** Does a command line's program look like one of our agent clients? Matches the
 *  registry binary names and the claude launcher's versioned binaries
 *  (`~/.local/share/claude/versions/2.1.237`), whose basename is a version. */
export function isAgentCommand(command: string): boolean {
  const argv0 = command.trim().split(/\s+/)[0] ?? "";
  if (CLAUDE_VERSIONED_BINARY_RE.test(argv0)) return true;
  const base = argv0.split("/").pop() ?? "";
  // interpreters (node/bun) are too generic for a whole-tree count
  if (/^(node|bun|deno)$/.test(base)) return false;
  return isRecognizedAgentComm(base);
}

/** Is this command line a Claude Code process: the launcher's versioned binary,
 *  a `claude` binary, or the CLI script under an interpreter? */
export function isClaudeCommand(command: string): boolean {
  const argv0 = command.trim().split(/\s+/)[0] ?? "";
  return CLAUDE_VERSIONED_BINARY_RE.test(argv0) || agentBinaryFromPsRow("", command) === "claude";
}

/** Program names that can be argv0 of a daemon. Anything else naming `_daemon`
 *  or a daemon file is talking ABOUT the daemon, not running it. */
const DAEMON_ARGV0_RE = /^(codecast|cast|bun|node|deno)(\.exe)?$/;

/**
 * Is this command line a codecast daemon? Matches all three install shapes:
 * source (`bun .../packages/cli/src/daemon.ts _daemon`), built JS
 * (`node .../dist/daemon.js`) and the compiled binary (`codecast -- _daemon`).
 *
 * Two tests keep the neighbours out, and both are load bearing because the
 * split brain sweep KILLS what this matches. The program has to be one of ours
 * or an interpreter, which rejects `nginx: master ... -g daemon off;`. And the
 * daemon token has to sit in the first argument position, which rejects every
 * cast command that merely mentions it: `cast send jx7c6zk restart the _daemon
 * now` and `cast blame packages/cli/src/daemon.ts` are ordinary commands, and
 * ps flattens quoting so a message body is just more argv tokens.
 *
 * It also deliberately misses `codecast _watchdog` and the worker shape
 * `codecast _worker <kind>`: those are meant to live.
 */
export function isDaemonCommand(command: string): boolean {
  const argv = command.trim().split(/\s+/).filter((t) => t.length > 0);
  if (argv.length < 2) return false;
  const argv0 = argv[0].split("/").pop() ?? "";
  if (!DAEMON_ARGV0_RE.test(argv0)) return false;
  // Interpreter flags (`bun --smol`, `node --enable-source-maps`), the argument
  // separator, and bun's own `run` subcommand sit before the entry point;
  // nothing else may. `bun run x/daemon.ts` executes the file in this process,
  // so it is a daemon like any other shape.
  const rest = /^(bun|deno)(\.exe)?$/.test(argv0) && argv[1] === "run" ? argv.slice(2) : argv.slice(1);
  const interpreter = /^(bun|node|deno)(\.exe)?$/.test(argv0);
  const positional = rest.filter((t, i) => t !== "--" && !t.startsWith("-") && !(interpreter && INTERPRETER_VALUE_FLAGS.has(rest[i - 1] ?? "")));
  const [first, second] = positional;
  if (!first) return false;
  return first === "_daemon" || /\/daemon\.(ts|js)$/.test(first) || (interpreter && /\/(main|index)\.(ts|js)$/.test(first) && second === "_daemon");
}

const INTERPRETER_VALUE_FLAGS = new Set(["--cwd", "--preload", "-r", "--require", "--import", "--config", "-c", "--env-file", "--tsconfig-override"]);

/** Every other daemon process on this machine, as the rows it was seen in — a
 *  killer needs the identity, not just the slot number. */
export function findOtherDaemonRows(procs: ProcRow[], selfPid = process.pid): ProcRow[] {
  return procs.filter((p) => p.pid !== selfPid && isDaemonCommand(p.command));
}

/** This user's other daemons: on a shared box every person runs one, and
 *  `cast stop` stops only its own. A row without a uid column is kept. */
export function ownDaemonPids(procs: ProcRow[], selfPid = process.pid, uid = process.getuid?.()): number[] {
  return findOtherDaemonRows(procs, selfPid).filter((p) => uid === undefined || p.uid === undefined || p.uid === uid).map((p) => p.pid);
}

/** The same list, as pids, for callers that only probe or signal once. */
export function findOtherDaemonPids(procs: ProcRow[], selfPid = process.pid): number[] {
  return findOtherDaemonRows(procs, selfPid).map((p) => p.pid);
}

export interface StaleTmuxServer {
  pid: number;
  command: string;
  /** The server's own row, so a caller can hand the whole generation to
   *  killProcessTree with the identity it was observed under. */
  row: ProcRow;
  /** Every process in its tree, the server excluded. The killer takes this
   *  list as it is: walking the table a second time to rebuild it can only
   *  disagree with the list the agent count was derived from, and it would
   *  drop the capture identity a delayed SIGKILL is judged against. */
  tree: ProcRow[];
  /** How many of those are agent processes (claude, codex, ...). */
  agents: number;
  /** The table holds this pid more than once, so `tree` is empty for want of a
   *  root to walk from rather than because the server holds nothing. */
  ambiguous: boolean;
}

/** A tmux argument that names a socket: -L or -S, alone, with its value attached,
 *  or grouped behind flags that take no value (`-uL private`). */
const TMUX_SOCKET_FLAG = /^-[2CDNUVhlquv]*[LS]/;

/** tmux SERVER processes on the default socket: daemonized (ppid 1) `tmux`
 *  rows not pinned to another socket with -L/-S. Clients attached from a shell
 *  keep their shell as parent and never match.
 *
 *  `ownerUid` keeps another user's server out of the list, and every caller that
 *  can end in a kill passes it. A row with no owner column is dropped by it too:
 *  a killer must fail closed. Omitting it reports every server on the socket. */
export function tmuxServerRows(procs: ProcRow[], ownerUid?: number): ProcRow[] {
  return procs.filter((p) => {
    if (p.ppid !== 1) return false;
    if (ownerUid !== undefined && p.uid !== ownerUid) return false;
    const argv = p.command.trim().split(/\s+/);
    const base = argv[0]?.split("/").pop();
    if (base !== "tmux") return false;
    return !argv.some((a, i) => i > 0 && TMUX_SOCKET_FLAG.test(a));
  });
}

/** Servers on the default socket other than the one tmux itself answers from.
 *  `livePid` null (tmux unreachable) reports every server, since none can be
 *  the live one. */
export function findStaleTmuxServers(procs: ProcRow[], livePid: number | null, ownerUid?: number): StaleTmuxServer[] {
  return tmuxServerRows(procs, ownerUid)
    .filter((s) => s.pid !== livePid)
    .map((s) => {
      const tree = descendantRows(procs, s.pid);
      const agents = tree.filter((p) => isAgentCommand(p.command)).length;
      const ambiguous = procs.filter((p) => p.pid === s.pid).length > 1;
      return { pid: s.pid, command: s.command, row: s, tree, agents, ambiguous };
    });
}

/**
 * What the daemon's unattended sweep may kill.
 *
 * The guards are all here so they can be tested without a process table or a tmux.
 *
 * No live pid means no kills at all: findStaleTmuxServers reports EVERY server
 * when it cannot name the live one, because none of them can be it, so a tmux
 * that is briefly unreachable would otherwise take the entire fleet down.
 *
 * Only this user's servers are candidates, because on a shared agent box
 * another account's server is neither stale nor ours.
 *
 * Only a server that `onDefaultSocket` shows sat on the default socket can be
 * its leftover. One started under a TMUX_TMPDIR of its own has the same command
 * line and is somebody's running work (a test backend, 2026-12-28), so it is
 * neither killed nor signalled, and nor is one whose socket cannot be read.
 *
 * And a server whose tree holds this process is refused outright. A daemon
 * started from inside a tmux pane, which is the ordinary from-source shape,
 * would otherwise kill itself and its watchdog on an hourly tick the moment its
 * own generation went stale. The whole tree goes with the server, so dropping
 * one pid from the list is not enough: the parent shell dies and takes this
 * process with it. Reported separately so the sweep can say what it spared.
 *
 * A stale server holding MORE agents than the live one is the fleet, not the
 * leftover: one `tmux new-session` against an overloaded server replaces the
 * socket and leaves every working agent on the unreachable side (87 of them on
 * 2026-10-06, all killed by this sweep). It goes to `restore`: the caller
 * signals it to retake the socket (restoreTmuxServerSocket), which makes the
 * newcomer the stale one, and the plan is asked again.
 */
export function staleTmuxServerKillPlan(
  procs: ProcRow[],
  livePid: number | null,
  ownerUid: number | undefined,
  onDefaultSocket: (pid: number) => boolean,
  selfPid: number = process.pid,
): { kill: StaleTmuxServer[]; restore: StaleTmuxServer[]; selfHosted: StaleTmuxServer[]; refused: "tmux-unreachable" | "owner-unknown" | null } {
  if (!Number.isInteger(livePid) || livePid! <= 1) return { kill: [], restore: [], selfHosted: [], refused: "tmux-unreachable" };
  if (!Number.isInteger(ownerUid) || ownerUid! < 0) return { kill: [], restore: [], selfHosted: [], refused: "owner-unknown" };
  const liveAgents = descendantRows(procs, livePid!).filter((p) => isAgentCommand(p.command)).length;
  const kill: StaleTmuxServer[] = [];
  const selfHosted: StaleTmuxServer[] = [];
  for (const server of findStaleTmuxServers(procs, livePid, ownerUid)) {
    if (!onDefaultSocket(server.pid)) continue;
    // An ambiguous server is spared for the same reason a self-hosting one is:
    // its tree walk returned nothing, so the table cannot say what it holds,
    // and "holds nothing" and "holds this daemon" look identical from here.
    if (server.ambiguous || server.pid === selfPid || server.tree.some((p) => p.pid === selfPid)) selfHosted.push(server);
    else kill.push(server);
  }
  // One socket, one winner: the largest generation that outnumbers the live one.
  const fleet = kill.reduce<StaleTmuxServer | null>((best, s) => (s.agents > (best?.agents ?? liveAgents) ? s : best), null);
  return fleet
    ? { kill: [], restore: [fleet], selfHosted, refused: null }
    : { kill, restore: [], selfHosted, refused: null };
}

/**
 * Hand the default socket back to an orphaned server. tmux recreates its
 * socket on SIGUSR1, which unlinks whatever sits at the path now, so the server
 * that replaced it becomes the unreachable one. True once tmux answers from
 * `pid` again.
 */
export async function restoreTmuxServerSocket(pid: number, waitMs = 10_000): Promise<boolean> {
  try {
    process.kill(pid, "SIGUSR1");
  } catch {
    return false;
  }
  const deadline = Date.now() + waitMs;
  for (;;) {
    if ((await liveTmuxServerPid()) === pid) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** The pid of the tmux server behind the default socket, or null when tmux is
 *  not installed or no server is running.
 *
 *  It names the socket, because a caller started inside a pane of a private
 *  server inherits that server's TMUX, and a plain `tmux` would answer for it:
 *  the real default server would then read stale and be killed.
 *
 *  Async because the daemon's hourly stale-generation sweep asks for it on the
 *  main event loop, where a tmux that takes seconds to answer would block every
 *  session's delivery. Through tmuxRunAsync, not a bare execFileAsync, because
 *  that is the call that enriches PATH: under launchd the daemon's PATH has no
 *  /opt/homebrew/bin, so a bare `tmux` is simply not found and every server
 *  reads stale. */
export async function liveTmuxServerPid(): Promise<number | null> {
  const { status, stdout } = await tmuxRunAsync(["-L", "default", "display-message", "-p", "#{pid}"], { timeout: 10_000 });
  const pid = parseInt(String(stdout ?? "").trim(), 10);
  return status === 0 && Number.isFinite(pid) && pid > 0 ? pid : null;
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** How long a process gets to honour SIGTERM before the identity check and the
 *  hard kill. Long enough for an agent to flush, short enough that a teardown
 *  request answers. */
export const KILL_GRACE_MS = 2_000;

/**
 * Was this row's start time recorded early enough to identify it later?
 *
 * `ps lstart` has one second resolution, so a process born inside the second
 * the table was captured shares its printed start time with anything the kernel
 * could put in that pid slot during the same second. Such a row is never
 * escalated: it is exactly the case where a pid that looks alive after the
 * grace window may be a different program.
 */
export function bornBeforeCaptureSecond(row: ProcRow): boolean {
  if (!row.startedAt || row.capturedAtMs === undefined) return false;
  const startedAtMs = Date.parse(row.startedAt);
  if (!Number.isFinite(startedAtMs)) return false;
  return startedAtMs < Math.floor(row.capturedAtMs / 1_000) * 1_000;
}

/**
 * Is the process at `snapshot.pid` right now still the one we snapshotted?
 *
 * Pid and start time must agree, and the snapshot's start time must be older
 * than its capture second: a process that took the pid since was born after
 * the capture, so its start time differs. The process group is no part of it,
 * since a process read just before its own setsid() is still that process.
 * Anything missing fails closed: a table without the identity columns cannot
 * license a SIGKILL.
 */
export function sameProcess(snapshot: ProcRow, live: ProcRow | null | undefined): boolean {
  if (!live || live.pid !== snapshot.pid) return false;
  if (!snapshot.startedAt || snapshot.startedAt !== live.startedAt) return false;
  return bornBeforeCaptureSecond(snapshot);
}

export interface KillTreeResult {
  /** Signalled processes that were gone by the end of the grace window. */
  terminated: number;
  /** Survivors that proved their identity and took a SIGKILL. */
  killed: number;
  /** Survivors left running because the table could not prove they are still
   *  the process we signalled. Nonzero here is a leak, not a failure to try. */
  unverified: number;
}

/**
 * SIGTERM a snapshotted set of processes, wait out the grace window, then
 * SIGKILL only the survivors the process table still identifies as the same
 * processes.
 *
 * Callers pass ROWS, not pids, and pass them from ONE table read taken before
 * the first signal. That is the whole point: a pid is a slot the kernel reuses,
 * and between the SIGTERM and the SIGKILL there is a window in which the pid we
 * are about to hard kill can belong to somebody else. The row carries the start
 * time and the capture instant that make the second signal provably aimed at
 * the first signal's target (ct-49537).
 *
 * Killing a tmux server or an agent alone leaks its tree, so callers pass the
 * root AND its descendants, descendants first.
 */
export async function killProcessTree(
  targets: ProcRow[],
  graceMs = KILL_GRACE_MS,
  deps: {
    readTable?: () => Promise<ProcRow[]>;
    sendSignal?: (pid: number, signal: NodeJS.Signals) => void;
    isAlive?: (pid: number) => boolean;
  } = {},
): Promise<KillTreeResult> {
  const readTable = deps.readTable ?? (() => snapshotProcessTableAsync({ timeout: 10_000 }));
  const alive = deps.isAlive ?? isAlive;
  const sendSignal = deps.sendSignal ?? ((pid, signal) => { try { process.kill(pid, signal); } catch {} });

  // Never signal this process or an init-like pid, whatever a caller hands over.
  const signalled = targets.filter((t) => Number.isInteger(t.pid) && t.pid > 1 && t.pid !== process.pid);
  for (const t of signalled) sendSignal(t.pid, "SIGTERM");
  if (signalled.length === 0) return { terminated: 0, killed: 0, unverified: 0 };

  // Poll rather than sleep the whole window: the common case is a tree that
  // dies at once, and a caller waiting on teardown should not pay 2s for it.
  // Every wait is a timer, so the daemon's loop keeps running through it.
  const deadline = Date.now() + graceMs;
  let survivors = signalled.filter((t) => alive(t.pid));
  while (survivors.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    survivors = survivors.filter((t) => alive(t.pid));
  }
  if (survivors.length === 0) return { terminated: signalled.length, killed: 0, unverified: 0 };

  // `process.kill(pid, 0)` above says the slot is occupied, not by whom. Only a
  // fresh table answers that, and only for the few pids still standing.
  const wanted = new Set(survivors.map((t) => t.pid));
  const live = new Map<number, ProcRow | null>();
  for (const row of await readTable()) {
    if (!wanted.has(row.pid)) continue;
    // Two rows for one pid in a non-atomic read leave no safe identity.
    live.set(row.pid, live.has(row.pid) ? null : row);
  }
  let killed = 0;
  let unverified = 0;
  for (const t of survivors) {
    const now = live.get(t.pid);
    // Absent from the fresh table: it exited between the last poll and the read.
    if (now === undefined) continue;
    if (!sameProcess(t, now)) { unverified++; continue; }
    sendSignal(t.pid, "SIGKILL");
    killed++;
  }
  return { terminated: signalled.length - killed - unverified, killed, unverified };
}
