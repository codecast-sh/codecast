/**
 * `git fetch` for everything that refreshes a checkout in the background.
 *
 * Kill git while it indexes a pack it has downloaded, and its index-pack goes on alone: it stores the pack with a
 * `pack-*.keep` beside it, which every later gc and repack then skips, no ref is written, and the next fetch downloads
 * the same objects again. So a fetch here gets a limit a real download fits in and is ended with all its children, a
 * repository runs one at a time across every process and worktree of it, and a caller that cannot wait stops waiting
 * (waitAtMost) while the download goes on.
 *
 * The running fetch is recorded in the repository's git directory. Whoever fetches next waits for it, ends it when it
 * is past its limit with nobody left to do so, and removes the .keep of one that died.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileAsync } from "./proc.js";
import { runGitGroup } from "./gitGroup.js";
import { isPidAlive } from "./pidAlive.js";
import { killProcessTree, snapshotProcessTableAsync } from "./processTable.js";

/** Longer than a large repository takes to download. */
export const FETCH_LIMIT_MS = 20 * 60_000;
const POLL_MS = 500;
/** How long a record may lack its pid: the moment between claiming the repository and git starting. */
const CLAIM_MS = 10_000;

export interface FetchResult { ok: boolean; stderr: string; timedOut: boolean }
interface FetchRecord { pid?: number; startedAt: number; limitMs: number }

/** The git directory every worktree of `cwd`'s repository shares, or null outside one. */
export async function gitCommonDir(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf-8", timeout: 30_000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** The last fetch asked for per repository, which the next one follows, or joins when it asks the same. */
const queued = new Map<string, { key: string; run: Promise<FetchResult> }>();

/** `git fetch <args>` in `cwd`, after any fetch the repository already runs. Never prompts, never rejects, and never holds the process open. */
export async function fetchRemote(cwd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; limitMs?: number } = {}): Promise<FetchResult> {
  const dir = await gitCommonDir(cwd);
  if (!dir) return { ok: false, stderr: `not a git repository: ${cwd}`, timedOut: false };
  const key = JSON.stringify([args, opts.env?.GIT_SSH_COMMAND]);
  const prior = queued.get(dir);
  if (prior?.key === key) return prior.run;
  const fetch = () => fetchAlone(dir, cwd, args, opts.env, opts.limitMs ?? FETCH_LIMIT_MS)
    .catch((e): FetchResult => ({ ok: false, stderr: (e as Error).message, timedOut: false }));
  const entry = { key, run: prior ? prior.run.then(fetch) : fetch() };
  queued.set(dir, entry);
  void entry.run.then(() => { if (queued.get(dir) === entry) queued.delete(dir); });
  return entry.run;
}

/** `run`'s result, or undefined when it takes longer than `ms`. The run itself goes on. */
export async function waitAtMost<T>(run: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([run, new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAlone(dir: string, cwd: string, args: string[], env: NodeJS.ProcessEnv | undefined, limitMs: number): Promise<FetchResult> {
  const file = path.join(dir, "codecast", "fetch.json");
  const claim: FetchRecord = { startedAt: Date.now(), limitMs };
  while (!claimRecord(file, claim)) {
    const held = readRecord(file);
    if (held && (await stillRuns(held))) await new Promise((r) => { setTimeout(r, POLL_MS).unref?.(); });
    else await settle(dir, file, held);
    claim.startedAt = Date.now();
  }
  let pid: number | undefined;
  const { code, stderr, timedOut } = await runGitGroup(["-C", cwd, "fetch", ...args], {
    env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0" },
    timeoutMs: limitMs,
    unref: true,
    onStart: (started) => {
      pid = started;
      fs.writeFileSync(file, JSON.stringify({ ...claim, pid }));
    },
  });
  // A fetch that succeeded removed its own .keep, and may have left git's background maintenance running.
  if (code === 0) fs.rmSync(file, { force: true });
  else await settle(dir, file, { ...claim, pid });
  return { ok: code === 0, stderr: timedOut ? `git fetch ended after ${Math.round(limitMs / 1000)}s` : stderr, timedOut };
}

function claimRecord(file: string, claim: FetchRecord): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, JSON.stringify(claim), { flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

/** The record on disk; one caught half written reads as claimed when the file was. Null when it is gone. */
function readRecord(file: string): FetchRecord | null {
  try {
    const text = fs.readFileSync(file, "utf-8");
    const startedAt = fs.statSync(file).mtimeMs;
    try { return JSON.parse(text) as FetchRecord; } catch { return { startedAt, limitMs: FETCH_LIMIT_MS }; }
  } catch {
    return null;
  }
}

/** Whether the recorded fetch is running and within its limit. One past it is ended here: the process that would have is gone. */
async function stillRuns(held: FetchRecord): Promise<boolean> {
  const age = Date.now() - held.startedAt;
  if (!held.pid) return age < CLAIM_MS;
  if (!isPidAlive(held.pid)) return false;
  // A grace past the limit, for the process that started it to end it first.
  const over = age > held.limitMs + 60_000;
  if (!over) return true;
  // By then the pid can be another program's, so only a group led by a git fetch is ended.
  const row = (await snapshotProcessTableAsync().catch(() => [])).find((p) => p.pid === held.pid);
  if (row && row.pgid === row.pid && /\bgit\b.* fetch /.test(row.command)) await (await import("./workflow/stationProcs.js")).endStation(row.pid, 5_000);
  return false;
}

/** Take a dead fetch's record away, with any .keep it left. An index-pack that outlived it would write one yet, so that ends first. */
async function settle(dir: string, file: string, held: FetchRecord | null): Promise<void> {
  if (!held) return;
  if (held.pid) await endIndexPack(held.pid);
  removeDeadKeeps(path.join(dir, "objects", "pack"), held.startedAt);
  // Another process may have settled the same dead fetch and claimed the repository since.
  if (readRecord(file)?.startedAt === held.startedAt) fs.rmSync(file, { force: true });
}

/** End the index-pack a dead fetch left in its process group. Matched by its command too: an old record's group id can be another program's by now. */
async function endIndexPack(group: number): Promise<void> {
  if (process.platform === "win32") return;
  try { process.kill(-group, 0); } catch { return; }
  const rows = (await snapshotProcessTableAsync().catch(() => [])).filter((p) => p.pgid === group && / index-pack .*--keep=fetch-pack /.test(p.command));
  await killProcessTree(rows, 5_000);
}

/**
 * Remove the .keep files a dead fetch left since `since`. git writes "fetch-pack <pid> on <host>" into the ones it
 * makes; one that names a live process or another host, or that says anything else, stays. Packs are never touched.
 */
export function removeDeadKeeps(packDir: string, since: number): string[] {
  let names: string[] = [];
  try { names = fs.readdirSync(packDir).filter((n) => /^pack-.*\.keep$/.test(n)); } catch { /* no packs yet */ }
  return names.filter((name) => {
    const keep = path.join(packDir, name);
    try {
      // A file's time can read a moment earlier than the clock that `since` came from.
      if (fs.statSync(keep).mtimeMs < since - 1_000) return false;
      const by = fs.readFileSync(keep, "utf-8").match(/^fetch-pack (\d+) on (\S+)\s*$/);
      if (!by || by[2] !== os.hostname() || isPidAlive(Number(by[1]))) return false;
      fs.unlinkSync(keep);
      return true;
    } catch {
      return false; // git removed it first
    }
  });
}
