// Stable-context building + recording, shared by the two injection paths:
//   - `cast stable-context` (the SessionStart hook for Claude Code) — resolves
//     env overrides, prints the block to stdout, records what it injected.
//   - the daemon's Codex threadStart (developerInstructions) — same builder,
//     records directly against the conversation it is spawning.
// One builder means the feed params, exclusion filtering, and the recorded
// item shape can never drift between agents.

import crypto from "crypto";
import fs from "fs";
import path from "path";
import { writeFileAtomicAsync } from "./fsAtomic.js";
import { callerHeaders } from "@codecast/shared/contracts/memoryCaller";
import { NO_MEMORY_ENV, NO_MEMORY_LINE } from "@codecast/shared/contracts/noMemoryLaunch";
import { sessionIdFromEnv } from "./sessionIdentity.js";
import { machineLoadFactor } from "./machineLoad.js";
import { keyedSerial } from "./invalidateSync.js";
import {
  isExcludedStableItem,
  resolveStableLaunch,
  type StableContextData,
  type StableContextItem,
  type StableFeedMode,
  type StableMode,
} from "@codecast/shared/contracts";
import { formatFeedResults } from "./formatter.js";
import type { PushedPoolRow } from "./workflow/flowPool.js";
import { orgContextBlock, type OrgWhere } from "@codecast/shared/contracts/orgWhere";
import { fitProjectContextBlock } from "@codecast/shared/contracts/projectContext";
import { PRIORITIES_CONTEXT } from "@codecast/shared/contracts/prioritiesContextText";
import { restoresTaskContext } from "@codecast/shared/tasks/resumeSources";
import { defaultConfigDir } from "./config/configDir.js";
import { resolveCastInvocation } from "./castInvocation.js";
import { spawn } from "./proc.js";
import { STABLE_CONTEXT_AFTER_VERB, STABLE_CONTEXT_SERVED_VERB } from "./fastPath.js";
import { DIR_BLOCK_KEY_MAX, wrapForClient, type StableHookClient, type StableHookPart } from "./stableContextHooks.js";
import { fetchDirectoryPool, fetchModsGuide, fetchOrgWhere, flowsLine, sendRepoFlows } from "./stableContextReads.js";

export * from "./stableContextHooks.js";
export { flowsLine };

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

export interface StableContextConfig {
  auth_token?: string;
  convex_url?: string;
  site_url?: string;
  stable_mode?: StableMode;
  stable_global?: boolean;
}

const servesFolder = async (c: StableContextConfig, o: BuildStableContextOptions) => !o.cwd || (await import("./servers/resolve.js")).addressServesFolder(c.convex_url, o.cwd);

export interface BuildStableContextOptions {
  mode: StableFeedMode;
  global: boolean;
  exclude?: string[];
  cwd?: string;
  /** The session being started (conversation id or agent session id), so the
   *  org context can say where it sits. Absent: the org context is unbound. */
  session?: string;
  /** Session start. A warm cache for this scope is rendered with no network
   *  wait at all; a cold one waits at most `budgetMs` for each live read and
   *  renders whatever arrived. Absent: wait for every live read. `launched`:
   *  the daemon started it, for whoever owns it, so the folder's cached read
   *  (the caller's own) does not speak for it. */
  start?: { budgetMs: number; source?: string; launched?: boolean };
  /** How the text goes out through Claude Code's hooks, which show the agent a
   *  preview of any one output past CLAUDE_HOOK_OUTPUT_MAX. "split": the org
   *  block as one output and the rest as another. "org": only the org block, for
   *  the process that prints it (it reads and renders nothing else). "whole":
   *  one output. Absent: a client that takes one text of any size. */
  claude?: "split" | "org" | "whole";
  /** Where the reads are cached (tests). */
  cacheDir?: string;
  /** The session runs without memory: no recent sessions, no pinned docs, and the line that says so. */
  noMemory?: boolean;
}

export interface BuiltStableContext {
  /** Everything, or everything but the org block when that goes out on its own. */
  text: string;
  /** The org block, "" when there is none. Set when it goes out on its own. */
  org?: string;
  data: StableContextData;
  /** Rendered from the cache or from a partial read, so the cache wants a refresh. */
  stale?: boolean;
}

// What a session without memory is given when stable mode is off for it: the one
// line that says it runs without memory, and nothing a person turned off (no feed,
// no project, no org). The card of what was injected is not written for it.
const LINE_ONLY = new WeakSet<object>();
export function noMemoryLineOnly(): BuiltStableContext {
  const data: StableContextData = { mode: "solo", injected_at: Date.now(), items: [] };
  LINE_ONLY.add(data);
  return { text: NO_MEMORY_LINE, data };
}

/** One scope's reads (a mode, a project scope, a directory). A read that failed is null. */
interface StableReads {
  feed: any | null;
  mods: string | null;
  pool: { rows: PushedPoolRow[]; flowsOn?: boolean; defaultFlow?: string | null; retired?: string[]; undecided?: boolean } | null;
  /** Where a session in this scope sits in the org; its session fields are filled per start. */
  where: OrgWhere | null;
}

interface StableCacheFile {
  at: number;
  opts: Pick<BuildStableContextOptions, "mode" | "global" | "cwd">;
  reads: StableReads;
}

const NO_READS: StableReads = { feed: null, mods: null, pool: null, where: null };

export function stableCacheDir(): string {
  return path.join(defaultConfigDir(), "stable-cache");
}

function stableScope(config: { auth_token: string; convex_url: string; site_url?: string }, opts: BuildStableContextOptions) {
  const siteUrl = config.site_url ?? config.convex_url.replace(".cloud", ".site");
  const projectPath = opts.global ? undefined : opts.cwd;
  const key = crypto.createHash("sha256")
    .update(JSON.stringify({ siteUrl, token: crypto.createHash("sha256").update(config.auth_token).digest("hex"), mode: opts.mode, projectPath: projectPath ?? null, cwd: opts.cwd ?? null }))
    .digest("hex").slice(0, 32);
  const dir = opts.cacheDir ?? stableCacheDir();
  return { siteUrl, projectPath, file: path.join(dir, `${key}.json`), sessionFile: (session: string) => path.join(dir, `org-${crypto.createHash("sha256").update(`${key}:${session}`).digest("hex").slice(0, 32)}.json`) };
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.promises.readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

// A launch and the warmer can refresh the same file concurrently. Serialize
// the comparison and rename, leaving unrelated folders free to make progress.
const publish = keyedSerial();

async function touch(file: string, when = new Date()): Promise<void> {
  await fs.promises.utimes(file, when, when);
}

// Session org reads and directory records expire by refresh time. Their mtime
// can advance without replacing the payload. The scope file uses mtime for
// last use instead, so the warmer can let an idle folder age out.
async function readTimed<T>(file: string): Promise<(T & { at: number }) | null> {
  try {
    const handle = await fs.promises.open(file, "r");
    try {
      const value = JSON.parse(await handle.readFile("utf8"));
      return { ...value, at: (await handle.stat()).mtimeMs };
    } finally { await handle.close(); }
  } catch { return null; }
}

async function writeCache(file: string, text: string, same?: (old: string) => boolean): Promise<void> {
  const old = await fs.promises.readFile(file, "utf8").catch(() => null);
  if (old !== null && (old === text || same?.(old))) {
    await touch(file);
  } else {
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFileAtomicAsync(file, text, { mode: 0o600 });
  }
}

/** A launch may read the previous complete block while a replacement is being prepared. */
export function writeStableBlock(file: string, text: string): Promise<void> {
  return publish(file, () => writeCache(file, text));
}

function writeJson(file: string, value: DirBlockMeta | { at: number; where: OrgWhere }) {
  const text = JSON.stringify(value);
  return writeCache(file, text, old => {
    try {
      const previous = JSON.parse(old);
      previous.at = value.at;
      if ("data" in value) previous.data.injected_at = value.data.injected_at;
      return JSON.stringify(previous) === text;
    } catch { return false; }
  }).catch(() => {});
}

function writeSessionWhere(file: string, where: OrgWhere) {
  return publish(file, () => writeJson(file, { at: Date.now(), where }));
}

/** The value if it settles within `ms`, else null; a rejection is null too. */
function within<T>(p: Promise<T | null>, ms?: number): Promise<T | null> {
  const safe = p.catch(() => null);
  if (ms === undefined) return safe;
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    void safe.then((v) => { clearTimeout(timer); resolve(v); });
  });
}

/** The <priorities> text session start injects: the server's, built for the session's owner, else (a server from before it) today's compiled text where priorities are on. */
export const prioritiesContextOf = (where: OrgWhere | null | undefined): string =>
  where?.priorities_context ?? (where?.priorities ? PRIORITIES_CONTEXT : "");

/** A per-session org read is the session's own only while it is fresh: a binding moves. */
const SESSION_WHERE_MAX_AGE_MS = 10 * 60_000;

/**
 * The org as a session that has just started sees it, from a read made for
 * another session in the same scope: the workspace, its roles and people are
 * shared; the session is new, so it has no title, lead, binding or seat yet.
 */
export function whereForNewSession(base: OrgWhere, session?: string, callerOwns = false): OrgWhere {
  const shortId = session && /^[a-z0-9]{12,}$/.test(session) ? session.slice(0, 7) : null;
  return {
    ...base,
    session: shortId ? { short_id: shortId, title: null, person: base.session?.person ?? null, lead: null } : null,
    work: { task: null, plan: null, project: null },
    seat: { how: "none", handles: [] },
    card: null,
    chain: [],
    roles: base.roles.map((r) => ({ ...r, seat: false })),
    project_context: null,
    talk_context: undefined,
    // The cached text lists the priorities of whoever the read was for: only the caller's own terminal start
    // reuses it; a daemon launch or a resume (perhaps a teammate's session) gets today's text until its own read.
    ...(!callerOwns || base.priorities_context_for_other ? { priorities_context: undefined, priorities_context_for_other: undefined } : {}),
  };
}

/** Read everything live, each read on its own clock. */
async function liveStableReads(
  config: { auth_token: string; convex_url: string; site_url?: string },
  opts: BuildStableContextOptions,
  budgetMs?: number,
): Promise<StableReads> {
  const { siteUrl, projectPath } = stableScope(config, opts);
  const readWhere = () => within(fetchOrgWhere(siteUrl, config.auth_token, opts.session, opts.cwd), budgetMs);
  if (opts.claude === "org") return { ...NO_READS, where: await readWhere() };
  const lookbackDays = opts.mode === "team" ? 14 : 7;
  const limit = opts.mode === "team" ? 15 : 10;
  const feed = (async () => {
    const response = await fetch(`${siteUrl}/cli/feed`, {
      method: "POST",
      // The recent sessions list is an agent read: the server leaves out a session started without memory.
      headers: { "Content-Type": "application/json", ...callerHeaders({ session: sessionIdFromEnv(), conversation: opts.session ?? process.env.CODECAST_CONVERSATION_ID }) },
      body: JSON.stringify({
        api_token: config.auth_token,
        // The list is for an agent whether or not a session is named (the warmer names none, and the next session starts from what it cached): the server leaves a session started without memory out.
        agent_read: true,
        // Over-fetch by the exclusion count so excluding cards doesn't shrink
        // the injected feed below its normal size.
        limit: Math.min(limit + (opts.exclude?.length ?? 0), 30),
        offset: 0,
        start_time: Date.now() - lookbackDays * 24 * 60 * 60 * 1000,
        project_path: projectPath,
      }),
      // Stable context is optional and must never hold up agent startup
      // indefinitely when the network or backend is unhealthy.
      signal: AbortSignal.timeout(15_000),
    });
    const result = (await response.json()) as any;
    return response.ok && !result?.error ? result : null;
  })();
  const [feedResult, mods, pool, where] = await Promise.all([
    within(feed, budgetMs),
    within(fetchModsGuide(siteUrl, config.auth_token, opts.cwd), budgetMs),
    within(fetchDirectoryPool(siteUrl, config.auth_token, opts.cwd), budgetMs),
    readWhere(),
    // Nothing read back: this checkout's own flows go up when they changed, for the web's Ship picker.
    within(sendRepoFlows(siteUrl, config.auth_token, opts.cwd), budgetMs),
  ]);
  return { feed: feedResult, mods, pool, where };
}

// A warmer must not count its own work as a session start. Take the use
// time after the network reads, in case a launch happened while they ran.
async function saveScope(file: string, opts: BuildStableContextOptions, reads: StableReads, previous: StableCacheFile | null, warming: boolean) {
  const value: StableCacheFile = { at: Date.now(), opts: { mode: opts.mode, global: opts.global, cwd: opts.cwd }, reads };
  try {
    const text = JSON.stringify(value);
    if (previous && JSON.stringify({ ...previous, at: value.at }) === text) {
      // The payload records its original refresh and mtime tracks session use.
      // Keep later identical refreshes visible across daemon and hook processes.
      if (!warming) await touch(file);
      const stamp = file + ".refreshed";
      try { await touch(stamp); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await fs.promises.writeFile(stamp, "", { flag: "wx", mode: 0o600 });
      }
      return;
    }
    const usedAt = warming ? (await fs.promises.stat(file)).mtime : null;
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFileAtomicAsync(file, text);
    if (usedAt) await touch(file, usedAt);
  } catch {
    // A cache that cannot be written only costs the next start its wait.
  }
}

/** Read the scope live and keep what arrived for the next start (a failed read keeps its cached copy, the org read is also this session's own). Run after a start and by the daemon's warmer. */
export async function refreshStableCache(config: StableContextConfig | null, opts: BuildStableContextOptions, warming = false): Promise<StableReads | null> {
  if (!config?.auth_token || !config?.convex_url || !(await servesFolder(config, opts))) return null;
  const auth = { auth_token: config.auth_token, convex_url: config.convex_url, site_url: config.site_url };
  const scope = stableScope(auth, opts);
  const live = await liveStableReads(auth, opts);
  return publish(scope.file, async () => {
    const previous = await readJson<StableCacheFile>(scope.file);
    const prev = previous?.reads ?? NO_READS;
    const reads: StableReads = {
      feed: live.feed ?? prev.feed,
      mods: live.mods ?? prev.mods,
      pool: live.pool ?? prev.pool,
      where: live.where ?? prev.where,
    };
    await saveScope(scope.file, opts, reads, previous, warming);
    if (opts.session && live.where) await writeSessionWhere(scope.sessionFile(opts.session), live.where);
    await writeDirBlock(opts, reads);
    return reads;
  });
}

/**
 * The name a terminal start's hooks build, with shell builtins only, for their
 * folder's blocks (one file per part): mode, scope and the folder with every other character
 * made "_". The block's first line holds the exact "mode|global|cwd", which the
 * script compares, so two folders that share a name never share a block. A
 * terminal session names itself by Claude's uuid, which the org fill does not
 * show, so one block serves every start in the folder. Null past a file name's length.
 */
export function dirBlockKey(mode: string, global: boolean, cwd: string): string | null {
  const key = `${mode}-${global ? 1 : 0}-${cwd.replace(/[^A-Za-z0-9._-]/g, "_")}`;
  return key.length <= DIR_BLOCK_KEY_MAX ? key : null;
}

function dirBlockHeader(mode: string, global: boolean, cwd: string): string {
  return `${mode}|${global ? 1 : 0}|${cwd}`;
}

/** What the two files of a folder's block, or of a launch's, hold. */
const PARTS: readonly StableHookPart[] = ["org", "rest"];

interface DirBlockMeta {
  at: number;
  opts: Pick<BuildStableContextOptions, "mode" | "global" | "cwd">;
  data: StableContextData;
}

function dirBlockFiles(key: string, dir = stableCacheDir()) {
  return {
    org: path.join(dir, `rendered-dir-org-${key}.txt`),
    rest: path.join(dir, `rendered-dir-rest-${key}.txt`),
    meta: path.join(dir, `rendered-dir-${key}.json`),
    /** The one-part block an older CLI wrote. Nothing refreshes it now, so it goes: an older script left without it runs the full command. */
    whole: path.join(dir, `rendered-dir-${key}.txt`),
  };
}

async function hasDirBlock(opts: BuildStableContextOptions): Promise<boolean> {
  const key = opts.cwd ? dirBlockKey(opts.mode, opts.global, opts.cwd) : null;
  if (!key) return true;
  const files = dirBlockFiles(key, opts.cacheDir);
  return Promise.all(PARTS.map((part) => fs.promises.access(files[part]))).then(() => true, () => false);
}

/** Render a folder's block from its cache for terminal starts to print with no process to start. */
async function writeDirBlock(opts: BuildStableContextOptions, reads: StableReads): Promise<void> {
  if (!opts.cwd) return;
  const key = dirBlockKey(opts.mode, opts.global, opts.cwd);
  if (!key) return;
  const base = { mode: opts.mode, global: opts.global, cwd: opts.cwd };
  const built = await renderStableContext({ ...base, claude: "split", start: { budgetMs: 0, source: "startup" } },
    { ...reads, where: reads.where && whereForNewSession(reads.where, undefined, true) }, true);
  if (!built) return;
  const files = dirBlockFiles(key, opts.cacheDir);
  const text = { org: built.org ?? "", rest: built.text };
  await publish(files.meta, async () => {
    await writeJson(files.meta, { at: Date.now(), opts: base, data: built.data });
    for (const part of PARTS) {
      await writeCache(files[part], `${dirBlockHeader(base.mode, base.global, base.cwd)}\n${wrapForClient("claude", text[part])}`).catch(() => {});
    }
    await fs.promises.rm(files.whole, { force: true }).catch(() => {});
  });
}

/** The warmer deletes a folder's block it has not refreshed for this long; the script prints any block it finds. */
const DIR_BLOCK_MAX_AGE_MS = 24 * 60 * 60_000;

/** A folder's block is re-read at most this often by the starts it served. */
const DIR_BLOCK_REFRESH_MS = 60_000;

/**
 * After stable-feed-rest.sh printed its part of a folder's block (`cast _stable-context-served
 * <key> <session id>`): record what the session was given, and refresh the
 * folder's cache and block for the next start.
 */
export async function runStableContextServed(config: StableContextConfig | null, key: string, sessionId: string, dir?: string): Promise<void> {
  if (!/^[A-Za-z0-9._-]+$/.test(key) || key.length > DIR_BLOCK_KEY_MAX || !config?.auth_token) return;
  const meta = await readTimed<DirBlockMeta>(dirBlockFiles(key, dir).meta);
  if (!meta) return;
  await Promise.all([
    /^[A-Za-z0-9-]{8,64}$/.test(sessionId) ? recordStableContext(config, { session_id: sessionId, data: { ...meta.data, injected_at: Date.now() } }) : null,
    Date.now() - meta.at > DIR_BLOCK_REFRESH_MS ? refreshStableCache(config, { ...meta.opts, ...(dir ? { cacheDir: dir } : {}) }) : null,
  ]);
}

/** A cache unused for this long is deleted. */
const STABLE_WARM_USED_WITHIN_MS = 3 * 24 * 60 * 60_000;
/**
 * Only caches used within this window are refreshed. Each refresh is about six
 * HTTP actions, and every HTTP action makes prod's module cache look up every
 * deployment module, so warming each folder of the last three days on every
 * machine cost prod ~20 calls/s at the Dec 19 peak (ct-114283). An older cache
 * still serves its next start, which refreshes it.
 */
const STABLE_WARM_ACTIVE_MS = 6 * 60 * 60_000;
/** The daemon re-reads a cache once it is older than this. */
export const STABLE_WARM_EVERY_MS = 10 * 60_000;

const warming = new Set<string>();

/** Refresh recent caches without competing with foreground work on a busy host. */
export async function warmStableCaches(config: StableContextConfig | null, dir = stableCacheDir(), now = Date.now(), load = machineLoadFactor): Promise<number> {
  dir = path.resolve(dir);
  if (warming.has(dir)) return 0;
  warming.add(dir);
  try {
    return await warmStablePass(config, dir, now, load);
  } finally {
    warming.delete(dir);
  }
}

async function warmStablePass(config: StableContextConfig | null, dir: string, now: number, load: () => number): Promise<number> {
  let names: string[];
  try {
    names = (await fs.promises.readdir(dir)).filter((n) => /^[0-9a-f]{32}\.json$/.test(n));
  } catch {
    return 0;
  }
  let warmed = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    let usedAt = 0;
    try { usedAt = (await fs.promises.stat(file)).mtimeMs; } catch { continue; }
    const cached = await readJson<StableCacheFile>(file);
    if (!cached?.opts) continue;
    // Old org reads for single sessions are never read again.
    // A removed worktree never starts a session again.
    const gone = !!cached.opts.cwd && await fs.promises.access(cached.opts.cwd).then(() => false, (e) => e.code === "ENOENT");
    const stamp = file + ".refreshed";
    if (gone || now - usedAt > STABLE_WARM_USED_WITHIN_MS) {
      await fs.promises.rm(file, { force: true });
      await fs.promises.rm(stamp, { force: true });
      continue;
    }
    if (now - usedAt > STABLE_WARM_ACTIVE_MS || now - cached.at < STABLE_WARM_EVERY_MS) continue;
    // Keep cleanup running, but defer optional network reads while overloaded.
    // Recheck each folder since load can rise during a pass.
    if (load() > 1) continue;
    const refreshed = await fs.promises.stat(stamp).catch(() => null);
    if (refreshed && now - refreshed.mtimeMs < STABLE_WARM_EVERY_MS) continue;
    await refreshStableCache(config, { ...cached.opts, cacheDir: dir }, true);
    warmed++;
  }
  // Per-session leftovers: org reads, and blocks rendered for a launch whose hook never ran.
  // A folder's block the warmer no longer refreshes is past serving (the hooks serve one a day old at most).
  for (const name of (await fs.promises.readdir(dir)).filter((n) => n.startsWith("org-") || n.startsWith("rendered-"))) {
    const file = path.join(dir, name);
    const maxAge = name.startsWith("rendered-dir-") ? DIR_BLOCK_MAX_AGE_MS : SESSION_WHERE_MAX_AGE_MS;
    try { if (now - (await fs.promises.stat(file)).mtimeMs > maxAge) await fs.promises.rm(file, { force: true }); } catch {}
  }
  return warmed;
}

function renderedStableFile(part: StableHookPart, conversationId: string, dir = stableCacheDir()): string {
  return path.join(dir, `rendered-${part}-${conversationId}.txt`);
}

/** How long a launch waits for its own session's org read before it renders from the cache. */
const LAUNCH_ORG_BUDGET_MS = 3_000;

/**
 * For a Claude session the daemon is about to launch: render its block now and
 * leave each part where its SessionStart hook prints it with no process to start, then
 * record it. The session's own org read (its lead, its binding) is waited for
 * briefly; everything else renders from the cache, which is refreshed after.
 * Runs beside the launch, so it is usually done before Claude reaches its hooks;
 * when it is not, each hook builds its part itself.
 */
export async function prepareLaunchStableContext(config: StableContextConfig | null, opts: BuildStableContextOptions & { session: string }): Promise<void> {
  if (!config?.auth_token || !config?.convex_url || !(await servesFolder(config, opts))) return;
  if (!/^[a-z0-9]+$/.test(opts.session)) return;
  const auth = { auth_token: config.auth_token, convex_url: config.convex_url, site_url: config.site_url };
  const scope = stableScope(auth, opts);
  const own = await within(fetchOrgWhere(scope.siteUrl, auth.auth_token, opts.session, opts.cwd), LAUNCH_ORG_BUDGET_MS);
  if (own) await writeSessionWhere(scope.sessionFile(opts.session), own);
  const built = await buildStableContext(config, { ...opts, claude: "split", start: { budgetMs: LAUNCH_ORG_BUDGET_MS, source: "startup", launched: true } });
  if (!built) return;
  const put = (part: StableHookPart, text: string) => writeStableBlock(renderedStableFile(part, opts.session, opts.cacheDir), wrapForClient("claude", text));
  await put("org", built.org ?? "").catch(() => {});
  // The hook that prints the rest records the start when it has to build it itself.
  try { await put("rest", built.text); } catch { return; }
  await Promise.all([
    recordStableContext(config, { conversation_id: opts.session, data: built.data }),
    built.stale ? refreshStableCache(config, opts) : null,
  ]);
}

/**
 * The most text one session-start output may hold. Claude Code shows the agent
 * a hook's output whole up to CLAUDE_HOOK_OUTPUT_MAX characters; past that it
 * sees a 2KB preview and a file path, so everything after the opening lines is
 * lost. The limit is per hook, so for Claude the org block goes out through a
 * hook of its own and this budget covers the rest (stableContextHooks.ts).
 * The feed and the project's instructions give way to it; nothing else does.
 */
export const STABLE_CONTEXT_BUDGET = 9_000; // bytes
/** Characters, not bytes. Measured on Claude Code 2.1.356: 9,999 arrive whole, 10,001 are cut. */
export const CLAUDE_HOOK_OUTPUT_MAX = 10_000;
/** Room kept for the feed's frame and the project instructions' own tags when the instructions are cut to fit. */
const PROJECT_FEED_RESERVE = 1_000;

/**
 * Render the org, mods and flows lead and the <stable-context> feed block.
 * Every session waits on its SessionStart hooks before it takes its first
 * message, so a start (`opts.start`) never waits on the network when an
 * earlier start in the scope left a cache. Whatever reads are missing are left
 * out; undefined only when nothing at all could be read.
 */
export async function buildStableContext(
  config: StableContextConfig | null,
  opts: BuildStableContextOptions,
): Promise<BuiltStableContext | undefined> {
  if (!config?.auth_token || !config?.convex_url || !(await servesFolder(config, opts))) return undefined;
  const auth = { auth_token: config.auth_token, convex_url: config.convex_url, site_url: config.site_url };
  const scope = stableScope(auth, opts);
  let reads: StableReads;
  let stale = false;
  const cached = opts.start ? await readJson<StableCacheFile>(scope.file) : null;
  if (cached) {
    // A use: the daemon keeps used caches warm.
    if (opts.claude !== "org") await touch(scope.file).catch(() => {});
    reads = { ...cached.reads };
    stale = true;
    const own = opts.session ? await readTimed<{ where: OrgWhere }>(scope.sessionFile(opts.session)) : null;
    const kept = own && Date.now() - own.at <= SESSION_WHERE_MAX_AGE_MS ? own.where : null;
    const resumed = !!opts.start?.source && opts.start.source !== "startup";
    // A session already at work (a resume, a compaction) has a title, a binding and perhaps a lead of its own, and its
    // person may have switched how it talks to them a moment ago: ask, briefly. A read kept from its start is the fallback.
    // The org part says nothing of how it talks, so it takes the kept read first.
    if (kept && (!resumed || opts.claude === "org")) reads.where = kept;
    else if (resumed) {
      // Read and empty is an answer too: nothing is said of the org, nor of clean chat. Only no answer falls back.
      const now = await within(fetchOrgWhere(scope.siteUrl, auth.auth_token, opts.session, opts.cwd).then((where) => ({ where })), opts.start?.budgetMs);
      reads.where = now ? now.where : kept ?? (reads.where && whereForNewSession(reads.where, opts.session));
    } else reads.where = reads.where && whereForNewSession(reads.where, opts.session, !opts.start?.launched);
  } else {
    reads = await liveStableReads(auth, opts, opts.start?.budgetMs);
    stale = !!opts.start && (!reads.feed || !reads.mods || !reads.pool || !reads.where);
    if (opts.start && !stale && opts.claude !== "org") await publish(scope.file, async () => saveScope(scope.file, opts, reads, await readJson<StableCacheFile>(scope.file), false));
  }

  return renderStableContext(opts, reads, stale);
}

async function renderStableContext(opts: BuildStableContextOptions, reads: StableReads, stale: boolean): Promise<BuiltStableContext | undefined> {
  const projectPath = opts.global ? undefined : opts.cwd;
  const limit = opts.mode === "team" ? 15 : 10;
  const exclude = opts.exclude ?? [];
  try {
    // What agents must act on (the org, the person's priorities, the mods' objects and blocks) leads;
    // the feed is background and gives up its oldest conversations to fit.
    const org = reads.where?.roles?.length ? orgContextBlock(reads.where) : "";
    const apart = opts.claude === "split" || opts.claude === "org";
    const prioritiesBlock = opts.claude === "org" ? "" : prioritiesContextOf(reads.where);
    const record = (text: string, items: StableContextItem[]): StableContextData => {
      const outputs = apart ? [org, text] : [text];
      const cut = (output: string) => !!opts.claude && output.length > CLAUDE_HOOK_OUTPUT_MAX;
      return {
        mode: opts.mode, global: opts.global, injected_at: Date.now(), items,
        org: !!org && !cut(outputs[0]),
        bytes: outputs.reduce((sum, output) => sum + Buffer.byteLength(output), 0),
        parts: outputs.map((output, i) => ({ name: !apart ? "whole" : i === 0 ? "org" : "rest", bytes: Buffer.byteLength(output), ...(cut(output) ? { over: true } : {}) })),
      };
    };
    if (opts.claude === "org") return org ? { text: "", org, data: record("", []) } : undefined;
    // How the session talks to its person decides whether they read any of it, so it leads.
    const talk = reads.where?.talk_context;
    const orgBlock = `${talk ? `\n\n${talk}` : ""}${org && !apart ? `\n\n${org}` : ""}${prioritiesBlock ? `\n\n${prioritiesBlock}` : ""}`;
    if (prioritiesBlock) {
      const { notePrioritiesOn } = await import("./prioritiesOn.js");
      await notePrioritiesOn();
    }
    // The session's project (session-projects.md SP6). After compaction or a
    // resume the task context hook brings it back, so it is not printed twice.
    // Its instructions give way to fit the budget beside what leads this text; the whole text stays one command away (cast project show).
    // A session without memory keeps the project's goal and instructions and loses its pinned docs (the cache holds them, built without a session).
    const project = opts.noMemory && reads.where?.project_context ? { ...reads.where.project_context, memory: [], memory_more: 0, no_memory: true } : reads.where?.project_context;
    const rest = `${reads.mods ?? ""}${!reads.pool || reads.pool.flowsOn === false ? "" : await flowsLine(opts.cwd, reads.pool.rows, reads.pool.defaultFlow, !!reads.pool.undecided, reads.pool.retired)}`;
    let projectBlock = "";
    if (project && !restoresTaskContext(opts.start?.source)) {
      projectBlock = `\n\n${fitProjectContextBlock(project, STABLE_CONTEXT_BUDGET - PROJECT_FEED_RESERVE - Buffer.byteLength(orgBlock + rest))}`;
    }
    const lead = `${opts.noMemory ? `${NO_MEMORY_LINE}\n\n` : ""}${orgBlock}${projectBlock}${rest}`.trim();
    // The recent sessions list is memory too.
    const result = opts.noMemory ? undefined : reads.feed;
    if (!result && !lead && !org) return undefined;

    let conversations = ((result?.conversations ?? []) as any[])
      .filter((conv) => !isExcludedStableItem(String(conv.id ?? ""), exclude))
      .slice(0, limit);
    const verifyNote =
      "This is a snapshot from session start — `cast feed` / `cast sessions` give the current picture. " +
      "Before attributing work to a session or messaging it about its work, check its evidence: `cast diff <id>` shows the files it changed, `cast read <id>` its recent turns. " +
      "A session's state says who is paying attention now, not who wrote what.";
    const instruction = opts.mode === "team"
      ? `This gives you bigger-picture visibility on what has been and is being worked on by the team.\n${verifyNote}`
      : `This gives you bigger-picture visibility on what you have been and are currently working on.\n${verifyNote}`;

    const render = () => {
      if (!result) return lead;
      const feed = stripAnsi(formatFeedResults({ ...result, conversations }, { projectPath }));
      return `${lead ? `${lead}\n\n` : ""}<stable-context mode="${opts.mode}">\n${instruction}\n\n${feed}\n</stable-context>`;
    };
    let text = render();
    while (Buffer.byteLength(text) > STABLE_CONTEXT_BUDGET && conversations.length) {
      conversations = conversations.slice(0, -1);
      text = render();
    }

    const items: StableContextItem[] = conversations.map((conv) => ({
      id: String(conv.id),
      title: String(conv.title ?? "Untitled"),
      project_path: conv.project_path ?? null,
      updated_at: conv.updated_at,
      message_count: conv.message_count,
      work_state: conv.work_state,
      is_live: conv.is_live,
      user_name: conv.user?.name ?? conv.user?.email ?? null,
      owner_name: conv.owner?.name ?? conv.owner?.email ?? null,
      owned_by_me: conv.owned_by_me,
    }));

    return {
      text,
      ...(apart ? { org } : {}),
      data: record(text, items),
      ...(stale ? { stale: true } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Report what was injected so the web can render it as cards. Keyed by conversation_id when the daemon exported it, else by the agent session id (the server spools records that arrive first). Fire-and-forget. */
export async function recordStableContext(
  config: StableContextConfig | null,
  payload: { session_id?: string; conversation_id?: string; data: StableContextData },
): Promise<void> {
  if (!config?.auth_token || !config?.convex_url) return;
  if (!payload.session_id && !payload.conversation_id) return;
  if (LINE_ONLY.has(payload.data)) return;
  const siteUrl = config.site_url ?? config.convex_url.replace(".cloud", ".site");
  try {
    await fetch(`${siteUrl}/cli/stable-context`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_token: config.auth_token,
        session_id: payload.session_id,
        conversation_id: payload.conversation_id,
        data: JSON.stringify(payload.data),
      }),
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    // Optional enhancement — never surface.
  }
}

/** Run the hidden session-start command without Commander or any of the CLI's
 * global lifecycle hooks. Stdout is reserved for the injected block because
 * the client consumes it as hook output. */
export async function runStableContextHook(
  config: StableContextConfig | null,
  client: StableHookClient = "claude",
  part?: StableHookPart,
): Promise<void> {
  // Hook payload on stdin: { session_id, cwd, source, ... }. Manual TTY runs
  // have no payload — fall back to process.cwd() and record by nothing.
  // Cursor's sessionStart payload names workspace_roots; Antigravity's
  // SessionStart payload uses camelCase conversationId and workspacePaths.
  let payload: { session_id?: string; conversationId?: string; cwd?: string; source?: string; workspace_roots?: string[]; workspacePaths?: string[]; cursor_version?: string } = {};
  if (!process.stdin.isTTY) {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf-8").trim();
      if (raw) payload = JSON.parse(raw);
    } catch {
      // Malformed payload — still inject from defaults.
    }
  }

  // Cursor imports Claude user hooks and runs them with its own payload
  // (marked by cursor_version). Its native sessionStart hook already injects
  // the feed with the right envelope, so the Claude hook must stay silent
  // here — raw text would at best log a parse error in Cursor, at worst
  // double-inject if Cursor ever learns to read Claude hook stdout.
  if (client === "claude" && payload.cursor_version) return;

  // Env overrides (exported by the daemon from the new-session page's choice)
  // beat the machine config; no mode from either → nothing to inject.
  const launch = resolveStableLaunch(process.env, config ?? {});
  if (!launch.mode) return;

  const sessionId = payload.session_id || payload.conversationId;
  const workspaceRoot = Array.isArray(payload.workspace_roots)
    ? payload.workspace_roots[0]
    : Array.isArray(payload.workspacePaths)
      ? payload.workspacePaths[0]
      : undefined;
  const buildOpts: BuildStableContextOptions = {
    mode: launch.mode,
    global: launch.global,
    exclude: launch.exclude,
    cwd: payload.cwd || workspaceRoot || process.cwd(),
    session: launch.conversationId || sessionId,
    // The daemon set it from the server row when it launched this process (a resume and a compaction run this hook again in the same environment).
    ...(process.env[NO_MEMORY_ENV] === "1" ? { noMemory: true } : {}),
  };
  // Each hook builds its own part, since the two run at once. The one that
  // prints the rest renders both, so its record says what the start was given.
  const claude = client !== "claude" ? undefined : part === "org" ? "org" : part === "rest" ? "split" : "whole";
  const built = await buildStableContext(config, { ...buildOpts, claude, start: { budgetMs: STABLE_COLD_BUDGET_MS, source: payload.source, launched: !!launch.conversationId } });
  if (!built) return;

  const text = part === "org" ? built.org : built.text;
  if (text) await new Promise<void>((resolve) => process.stdout.write(wrapForClient(client, text), () => resolve()));
  if (part === "org") return;
  // The agent waits for this process to exit, so what follows the injection
  // runs in a detached child: the record of what was injected (the web renders
  // it as cards at the top of the conversation; the daemon-exported
  // conversation id avoids a lookup race, and terminal-started sessions fall
  // back to the agent session id, which the server spools until the
  // conversation registers), and a refresh of the cache this start read.
  await startStableContextAfter({
    record: { conversation_id: launch.conversationId, session_id: sessionId, data: built.data },
    ...(built.stale || !await hasDirBlock(buildOpts) ? { refresh: buildOpts } : {}),
  });
}

/** How long a start with no cache for its scope waits for each live read. */
export const STABLE_COLD_BUDGET_MS = 1_500;

interface StableContextAfterJob {
  record: { conversation_id?: string; session_id?: string; data: StableContextData };
  refresh?: BuildStableContextOptions;
}

async function startStableContextAfter(job: StableContextAfterJob): Promise<void> {
  try {
    const dir = path.join(defaultConfigDir(), "stable-cache");
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `after-${process.pid}-${Date.now()}.job.json`);
    await writeFileAtomicAsync(file, JSON.stringify(job));
    const { cmd, prefixArgs } = resolveCastInvocation();
    spawn(cmd, [...prefixArgs, STABLE_CONTEXT_AFTER_VERB, file], { detached: true, stdio: "ignore" }).unref();
  } catch {
    // Optional enhancement — never surface.
  }
}

/** The detached half of the hook: record what was injected, and refresh the cache it read. */
export async function runStableContextAfter(config: StableContextConfig | null, file: string): Promise<void> {
  let job: StableContextAfterJob;
  try {
    job = JSON.parse(await fs.promises.readFile(file, "utf-8"));
  } finally {
    await fs.promises.rm(file, { force: true });
  }
  await Promise.all([
    recordStableContext(config, job.record),
    job.refresh ? refreshStableCache(config, job.refresh) : null,
  ]);
}
