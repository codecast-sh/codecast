// The daemon's side of temporary sessions: read the server's tombstones, keep them,
// and at the hard delete remove the session's local files.
//
// `maintainTemporaryCleanup` runs on a timer the daemon already has. One run reads
// the person's whole list of deleted sessions (every id each held; expired ones are
// not read, the server handles their writes), saves it where the transcript gate and a restarted daemon find it
// (temporaryTombstones.ts), and then deals with each deleted session's local files
// (temporaryLocalFiles.ts). What was deleted and what was left is written to
// temporary-cleanup.log in the codecast dir. That log stays on this machine: nothing
// here is sent anywhere.

import * as fs from "node:fs";
import * as path from "node:path";
import { codecastPath } from "./codecastDir.js";
import { applyServerTombstones, deletedEntry, markBusy, markHandled, unhandledDeleted, type ServerTombstones } from "./temporaryTombstones.js";
import { createIsRunning } from "./temporaryLiveness.js";
import { createRemover, type FileDeps, type Outcome } from "./temporaryLocalFiles.js";

interface Page extends ServerTombstones {
  next: string | null;
}

export interface CleanupDeps {
  /** One page of the server's list, from the cursor given. Throws when the server cannot answer. */
  fetchPage: (cursor: string | null) => Promise<Page>;
  files: FileDeps;
  log: (line: string) => void;
  now?: () => number;
}

export interface CleanupResult {
  /** The list was read in full and saved. */
  refreshed: boolean;
  deleted: number;
  left: number;
  /** Sessions kept for the next run: an agent still holds them. */
  waiting: number;
}

const MAX_PAGES = 200;
/** The server lists expired sessions first, then deleted ones: start at the deleted. */
const FIRST_CURSOR = JSON.stringify({ source: "deleted", cursor: null });
const MAX_SESSIONS_PER_RUN = 25;
const LOG_FILE = "temporary-cleanup.log";
const LOG_LIMIT_BYTES = 200 * 1024;
const FAILURE_LOG_EVERY_MS = 6 * 60 * 60 * 1000;
let lastFailureLogged = 0;

function describe(id: string, outcome: Outcome): string {
  const what = outcome.target ? ` ${outcome.target}` : "";
  const why = outcome.reason ? ` (${outcome.reason})` : "";
  return `${outcome.action} ${outcome.agent}${what} of session ${id}${why}`;
}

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
  try {
    applyServerTombstones(await readAll(deps.fetchPage));
    result.refreshed = true;
  } catch (err) {
    // The saved list still holds; files of sessions it already calls deleted are dealt with below.
    const at = (deps.now ?? Date.now)();
    if (at - lastFailureLogged >= FAILURE_LOG_EVERY_MS) deps.log(`could not read the tombstone list, using the saved one: ${(err as Error)?.message ?? err}`);
    lastFailureLogged = at;
  }

  const remover = createRemover(deps.files);
  for (const id of unhandledDeleted().slice(0, MAX_SESSIONS_PER_RUN)) {
    const outcomes = await remover.remove(id, deletedEntry(id));
    if (!outcomes.length) deps.log(`no local file found for deleted session ${id}`);
    for (const outcome of outcomes) {
      deps.log(describe(id, outcome));
      if (outcome.action === "deleted") result.deleted++;
      else if (outcome.action !== "busy") result.left++;
    }
    if (outcomes.some((o) => o.action === "busy")) {
      result.waiting++;
      markBusy(id, (deps.now ?? Date.now)());
    } else markHandled(id, (deps.now ?? Date.now)());
  }
  return result;
}

/** Append to the local log, keeping its newest half once it grows past its limit. */
export function appendCleanupLog(line: string, now = Date.now()): void {
  const file = codecastPath(LOG_FILE);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > LOG_LIMIT_BYTES) {
      const text = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, text.slice(text.indexOf("\n", text.length / 2) + 1), { mode: 0o600 });
    }
    fs.appendFileSync(file, `[${new Date(now).toISOString()}] ${line}\n`, { mode: 0o600 });
  } catch { /* a log that cannot be written must not stop the cleanup */ }
}

async function psLines(): Promise<string> {
  const { execFileAsync } = await import("./proc.js");
  try {
    return (await execFileAsync("ps", ["-axww", "-o", "args="], { encoding: "utf-8", timeout: 5000, maxBuffer: 8 * 1024 * 1024 })).stdout;
  } catch { return ""; }
}

/** The real dependencies: this machine's agent directories, `ps`, the agent's own command, the person's server. */
export async function realCleanupDeps(): Promise<CleanupDeps> {
  const [{ claudeConfigDirs }, { claudeSessionProcessAlive }, { machineCodexHome }, { convexClient }, proc] = await Promise.all([
    import("./claudeConfigDirs.js"),
    import("./claudeSessionAlive.js"),
    import("./codexAuthDecode.js"),
    import("./remote/convexClient.js"),
    import("./proc.js"),
  ]);
  const { registeredOpencodeStores, opencodeDbPath } = await import("./opencodeStorage.js");
  const isRunning = createIsRunning({
    claudeAlive: (id) => claudeConfigDirs().some((dir) => claudeSessionProcessAlive(path.join(dir, "sessions"), id)),
    psLines,
    codexRegistryFile: () => codecastPath("app-server-threads.json"),
  });
  return {
    fetchPage: async (cursor) => {
      const { client, token } = await convexClient({ timeoutMs: 30_000 });
      return client.query("sessionDelete:temporaryTombstones", { api_token: token, limit: 500, ...(cursor ? { cursor } : {}) });
    },
    files: {
      claudeConfigDirs: () => claudeConfigDirs(),
      codexHome: () => machineCodexHome(),
      isRunning,
      opencodeStores: () => [{ path: opencodeDbPath(), profile: null }, ...registeredOpencodeStores().map(([dbPath, profile]) => ({ path: dbPath, profile }))],
      runAgent: async (command, args) => {
        if (!proc.whichBin(command)) throw Object.assign(new Error("not installed"), { code: "ENOENT" });
        try {
          const { stdout } = await proc.execFileAsync(command, args, { encoding: "utf-8", timeout: 30_000 });
          return { code: 0, output: stdout };
        } catch (err) {
          return { code: typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : null, output: "" };
        }
      },
    },
    log: appendCleanupLog,
  };
}

let running = false;

/** One run with the real dependencies. Never throws and never overlaps itself. */
export async function maintainTemporaryCleanup(): Promise<CleanupResult | null> {
  if (running) return null;
  running = true;
  try {
    return await runTemporaryCleanup(await realCleanupDeps());
  } catch (err) {
    appendCleanupLog(`cleanup stopped: ${(err as Error)?.message ?? err}`);
    return null;
  } finally {
    running = false;
  }
}
