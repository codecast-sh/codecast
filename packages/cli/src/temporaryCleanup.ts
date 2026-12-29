// The daemon's side of temporary sessions: read the server's tombstones, keep them,
// and at the hard delete remove the session's local files.
//
// `maintainTemporaryCleanup` runs on a timer the daemon already has (every 5 minutes, but a run reads the list at most hourly). One run reads
// the person's whole list of deleted sessions (every id each held; expired ones are
// not read, the server handles their writes), saves it where the transcript gate and a restarted daemon find it
// (temporaryTombstones.ts), and then deals with each deleted session's local files
// (temporaryLocalFiles.ts), but only in a run whose read of the list finished: with the saved list alone nothing is removed, since
// it may name an id a live session took since. Deleting is off until this machine's config.json turns it on (`deletingIsOn`): off, a run
// does everything but the deletion and logs what it would delete. A complete read drops every entry the server no longer lists. What was deleted and what was left is written to
// temporary-cleanup.log in the codecast dir. That log stays on this machine: nothing
// here is sent anywhere.

import * as fs from "node:fs";
import * as path from "node:path";
import { codecastPath } from "./codecastDir.js";
import { defaultConfigDir } from "./config/configDir.js";
import { readConfigFile, sharedConfigFile } from "./config/sharedConfig.js";
import { applyServerTombstones, deletedEntry, markBusy, markHandled, markNotFound, unhandledDeleted, type ServerTombstones } from "./temporaryTombstones.js";
import { createFileHeld, createIsRunning, createOpencodeRunning, type LsofResult } from "./temporaryLiveness.js";
import { createRemover, type FileDeps, type Outcome, type RunResult } from "./temporaryLocalFiles.js";
import { mayDelete, numberLog } from "./workspace/recordHold.js";

interface Page extends ServerTombstones {
  next: string | null;
}

export interface CleanupDeps {
  /** One page of the server's list, from the cursor given. Throws when the server cannot answer. */
  fetchPage: (cursor: string | null) => Promise<Page>;
  /** This machine is signed in. Without a token the server cannot say whose list this is, so nothing runs: no read, no prune, no cleanup. */
  signedIn: () => Promise<boolean>;
  files: FileDeps;
  log: (line: string) => void;
  now?: () => number;
}

export interface CleanupResult {
  /** The list was read in full and saved. */
  refreshed: boolean;
  deleted: number;
  left: number;
  /** Sessions kept for a later run: an agent still holds them, or deleting is off. */
  waiting: number;
  /** Sessions due now that this run did not reach (the per-run limit). */
  more?: boolean;
}

/** The server reads at most this many deleted rows a call (each is checked against the conversations that hold its id), so a long list takes many calls. */
const PAGE_SIZE = 100;
const MAX_PAGES = 1000;
/** The server lists expired sessions first, then deleted ones: start at the deleted. */
const FIRST_CURSOR = JSON.stringify({ source: "deleted", cursor: null });
const MAX_SESSIONS_PER_RUN = 25;
const LOG_FILE = "temporary-cleanup.log";
const LOG_LIMIT_BYTES = 200 * 1024;
const FAILURE_LOG_EVERY_MS = 6 * 60 * 60 * 1000;
let lastFailureLogged = 0;

/** For tests: a failure streak starts over. */
export function resetFailureLog(): void {
  lastFailureLogged = 0;
}

function describe(id: string, outcome: Outcome): string {
  const what = outcome.target ? ` ${outcome.target}` : "";
  const why = outcome.reason ? ` (${outcome.reason})` : "";
  return `${outcome.action} ${outcome.agent}${what} of session ${id}${why}`;
}

/** Not decided for good: the session is asked about again, and its proof is kept. */
const later = (outcome: Outcome) => outcome.action === "busy" || outcome.action === "would delete";

async function readAll(fetchPage: CleanupDeps["fetchPage"]): Promise<ServerTombstones> {
  const all: ServerTombstones = { deleted: [] };
  let cursor: string | null = FIRST_CURSOR;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page: Page = await fetchPage(cursor);
    all.deleted.push(...page.deleted);
    if (!page.next) return all;
    cursor = page.next;
  }
  throw new Error("the tombstone list did not end");
}

export async function runTemporaryCleanup(deps: CleanupDeps): Promise<CleanupResult> {
  const result: CleanupResult = { refreshed: false, deleted: 0, left: 0, waiting: 0 };
  const now = deps.now ?? Date.now;
  if (!(await deps.signedIn())) return result;
  try {
    // Only a read that finished reaches the saved list: a failed one changes nothing, and so prunes nothing.
    applyServerTombstones(await readAll(deps.fetchPage));
    result.refreshed = true;
  } catch (err) {
    // The saved list still holds and keeps gating the sync. No file goes in this run: the saved list may name an id that a live
    // session took since, and only a read that finished says which ids are still deleted.
    const at = now();
    if (at - lastFailureLogged >= FAILURE_LOG_EVERY_MS) {
      deps.log(`could not read the tombstone list, so no file is removed this time: ${(err as Error)?.message ?? err}`);
      lastFailureLogged = at;
    }
    return result;
  }

  const remover = createRemover({ ...deps.files, now });
  const due = unhandledDeleted(now());
  if (due.length > MAX_SESSIONS_PER_RUN) result.more = true;
  for (const id of due.slice(0, MAX_SESSIONS_PER_RUN)) {
    const outcomes = await remover.remove(id, deletedEntry(id));
    if (!outcomes.length) deps.log(`no local file found for deleted session ${id}, it is looked for again later`);
    for (const outcome of outcomes) {
      deps.log(describe(id, outcome));
      if (outcome.action === "deleted") result.deleted++;
      else if (!later(outcome)) result.left++;
    }
    if (outcomes.some(later)) {
      result.waiting++;
      markBusy(id, now());
    } else if (!outcomes.length) markNotFound(id, now());
    else { markHandled(id, now()); deps.files.forgetProven?.(id); }
  }
  return result;
}

/** Append to the local log, keeping its newest half once it grows past its limit. While the log is on the never-touch list all of it is
 *  kept: it moves aside under a number of its own, and stays one file when it cannot be moved. */
export function appendCleanupLog(line: string, now = Date.now()): void {
  const file = codecastPath(LOG_FILE);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > LOG_LIMIT_BYTES) {
      if (mayDelete(file)) {
        const text = fs.readFileSync(file, "utf8");
        fs.writeFileSync(file, text.slice(text.indexOf("\n", text.length / 2) + 1), { mode: 0o600 });
      } else try { numberLog(file); } catch { /* it grows past its limit instead */ }
    }
    fs.appendFileSync(file, `[${new Date(now).toISOString()}] ${line}\n`, { mode: 0o600 });
  } catch { /* a log that cannot be written must not stop the cleanup */ }
}

/** The `ps` call is one the worker protocol carries (workers/operations.ts psShapes), so it runs off the daemon's loop and does not use up the
 *  one-time [WORKER-ENV-DROPPED] warning. Each line is `pid ppid uid command`: the checks look for an id or `opencode` anywhere in it. */
export const PS_ARGS = ["-axww", "-o", "pid=,ppid=,uid=,command="];
export const PS_OPTIONS = { encoding: "utf-8", timeout: 5000, maxBuffer: 8 * 1024 * 1024 } as const;

export async function psLines(): Promise<string | null> {
  const { execFileAsync } = await import("./proc.js");
  try {
    return (await execFileAsync("ps", PS_ARGS, PS_OPTIONS)).stdout;
  } catch { return null; } // a `ps` that failed knows nothing: the caller treats the session as held
}

/** The agent's own command, found and run the way the daemon runs OpenCode's server (opencodeServer.ts): under launchd or the systemd unit the
 *  daemon's PATH is bare, so the binary is looked for on `agentSpawnPath` with `~/.opencode/bin` first, and the child gets that PATH too.
 *  A command that is not there throws ENOENT, which the caller reads as "try again", never as a final answer. */
export async function runAgentCommand(command: string, args: string[], timeoutMs = 30_000, searchPath?: string): Promise<RunResult> {
  const [proc, { agentSpawnPath }] = await Promise.all([import("./proc.js"), import("./agentSpawnPath.js")]);
  // `searchPath` replaces the whole search, for a test that must never find a command installed on the machine it runs on.
  const pathEnv = searchPath ?? agentSpawnPath(process.env.HOME && `${process.env.HOME}/.opencode/bin`);
  const found = proc.whichBin(command, pathEnv);
  if (!found) throw Object.assign(new Error("not installed"), { code: "ENOENT" });
  try {
    const { stdout } = await proc.execFileAsync(found, args, { encoding: "utf-8", timeout: timeoutMs, env: { ...process.env, PATH: pathEnv } });
    return { code: 0, output: stdout };
  } catch (err) {
    const e = err as { code?: unknown; killed?: boolean; signal?: unknown };
    // A command that could not start (ENOENT, EACCES) or was killed has no exit code: the caller sees null and a reason.
    if (typeof e.code === "string") throw err;
    return { code: typeof e.code === "number" ? e.code : null, output: "" };
  }
}

/** `lsof -w -t -- <file>`: exit 1 with no output is "nobody has it open". Anything else the liveness check reads as unknown. */
export async function lsofOf(file: string): Promise<LsofResult> {
  const { execFileAsync } = await import("./proc.js");
  try {
    const { stdout, stderr } = await execFileAsync("lsof", ["-w", "-t", "--", file], { encoding: "utf-8", timeout: 5000, maxBuffer: 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown };
    return { code: typeof e.code === "number" ? e.code : null, stdout: typeof e.stdout === "string" ? e.stdout : "", stderr: typeof e.stderr === "string" ? e.stderr : "" };
  }
}

/** Whether this machine's own config.json turns deleting on (`temporary_files_delete`), read from disk on every call. A file that is
 *  missing or cannot be read, and any value but `true`, is off. Managed policy is left out: only a word on this machine turns it on.
 *  What goes once it is on: the transcript of a Claude session whose id this daemon gave it, when it ends at the last message the server held.
 *  What stays: every Codex, OpenCode and other agent's session (their ids earn no proof today, provenLinks.ts), Claude sessions started by hand,
 *  the transcripts of ids a session left, and Claude's per-session folder of tool results and subagents. */
export function deletingIsOn(): boolean {
  return readConfigFile(sharedConfigFile(defaultConfigDir()))?.temporary_files_delete === true;
}

/** The real dependencies: this machine's agent directories, `ps`, `lsof`, the agent's own command, the person's server.
 *  `probes` replaces the two process probes, so a test never runs them against the real machine. */
export async function realCleanupDeps(probes: { psLines?: () => Promise<string | null>; lsof?: (file: string) => Promise<LsofResult>; client?: () => Promise<{ client: { query: (name: string, args: Record<string, unknown>) => Promise<Page> }; token: string }> } = {}): Promise<CleanupDeps> {
  const ps = probes.psLines ?? psLines;
  const [{ claudeConfigDirsChecked }, { claudeSessionProcessState }, { machineCodexHome }, { convexClient }] = await Promise.all([
    import("./claudeConfigDirs.js"),
    import("./claudeSessionAlive.js"),
    import("./codexAuthDecode.js"),
    import("./remote/convexClient.js"),
  ]);
  const { localConversationEntry } = await import("./localConversationMap.js");
  const { provenLinkState, forgetProvenLink } = await import("./provenLinks.js");
  const clientOf = probes.client ?? (() => convexClient({ timeoutMs: 30_000 }));
  const { registeredOpencodeStores, opencodeDbPath } = await import("./opencodeStorage.js");
  const isRunning = createIsRunning({
    // A config dir that cannot be read may hold a live session of this id: unknown counts as alive.
    claudeAlive: (id) => {
      const { dirs, unreadable } = claudeConfigDirsChecked();
      return unreadable || dirs.some((dir) => claudeSessionProcessState(path.join(dir, "sessions"), id) !== "none");
    },
    psLines: ps,
    codexRegistryFile: () => codecastPath("app-server-threads.json"),
  });
  return {
    signedIn: async () => Boolean((await clientOf().catch(() => null))?.token),
    fetchPage: async (cursor) => {
      const { client, token } = await clientOf();
      // A call without a token answers an EMPTY list, and a complete read of an empty list drops every saved entry: never make it.
      if (!token) throw new Error("not signed in");
      return client.query("sessionDelete:temporaryTombstones", { api_token: token, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
    },
    files: {
      // Fresh reads, not the 60 s cache the rest of the daemon shares, since this one is acted on.
      claudeConfigDirs: () => claudeConfigDirsChecked().dirs,
      claudeDirsUnreadable: () => claudeConfigDirsChecked().unreadable,
      // The proof a file is the deleted session's own: the machine's own record of which conversation each session id synced into.
      localConversation: (id) => localConversationEntry(id),
      provenLink: (id, conversation) => provenLinkState(id, conversation),
      forgetProven: forgetProvenLink,
      deletes: deletingIsOn,
      codexHome: () => machineCodexHome(),
      // Where codexAccounts.ts keeps each saved profile's home (`codex-accounts/<name>`), which a thread copied for resume (codexThreadHome.ts) also lands in.
      codexProfilesDir: () => path.join(defaultConfigDir(), "codex-accounts"),
      isRunning,
      isHeld: createFileHeld(probes.lsof ?? lsofOf),
      opencodeRunning: createOpencodeRunning({ psLines: ps }),
      opencodeStores: () => [{ path: opencodeDbPath(), profile: null }, ...registeredOpencodeStores().map(([dbPath, profile]) => ({ path: dbPath, profile }))],
      runAgent: (command, args) => runAgentCommand(command, args),
    },
    log: appendCleanupLog,
  };
}

let running = false;
/** The whole list of deleted sessions is read at most this often, and once at the start of the daemon. The daemon's timer fires every 5 minutes. A session
 *  an agent held (busy) is tried again only in a run that read the list, so its retry (BUSY_RETRY_MS, then slower) lands on the next read: a session
 *  deleted now is cleaned up within the hour, not the minute. */
export const READ_EVERY_MS = 60 * 60 * 1000;
/** When the list was last read in full, and whether that run left due sessions for a next one (the per-run limit). */
let lastRead: number | null = null;
let backlog = false;
/** After a read that failed the next try waits twice as long as the one before, from the daemon's tick up to an hour, so a server that is down
 *  or a token that is refused is not asked up to a thousand times every five minutes. A read that finished starts it over. */
const BACKOFF_FIRST_MS = 5 * 60 * 1000;
let failures = 0;
let retryNotBefore = 0;

/** For tests: the daemon starts over, so the next run reads. */
export function resetReadSchedule(): void {
  lastRead = null;
  backlog = false;
  running = false;
  failures = 0;
  retryNotBefore = 0;
}

/** One run with the real dependencies, when one is due: the first since the daemon started, one hour after the last full read, the next tick after
 *  a read that failed (after a wait that doubles, up to an hour) or that left due sessions unreached. In between it does nothing, not even a read: nothing is removed without a full read that
 *  finished in the same run. Never throws and never overlaps itself. */
export async function maintainTemporaryCleanup(opts: { now?: number; deps?: () => Promise<CleanupDeps> } = {}): Promise<CleanupResult | null> {
  const at = opts.now ?? Date.now();
  if (running) return null;
  if (lastRead !== null && !backlog && at - lastRead < READ_EVERY_MS) return null;
  if (failures > 0 && at < retryNotBefore) return null;
  running = true;
  const failed = () => { failures++; retryNotBefore = at + Math.min(BACKOFF_FIRST_MS * 2 ** (failures - 1), READ_EVERY_MS); };
  try {
    const result = await runTemporaryCleanup(await (opts.deps ?? realCleanupDeps)());
    if (result.refreshed) { lastRead = at; backlog = Boolean(result.more); failures = 0; } else failed();
    return result;
  } catch (err) {
    failed();
    appendCleanupLog(`cleanup stopped: ${(err as Error)?.message ?? err}`);
    return null;
  } finally {
    running = false;
  }
}
