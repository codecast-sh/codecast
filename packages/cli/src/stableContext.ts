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
import { formatModGuide } from "./mods/guide.js";
import { defaultConfigDir } from "./config/configDir.js";
import { resolveCastInvocation } from "./castInvocation.js";
import { spawn } from "./proc.js";
import { STABLE_CONTEXT_AFTER_VERB, STABLE_CONTEXT_SERVED_VERB } from "./fastPath.js";
import { DIR_BLOCK_KEY_MAX, wrapForClient, type StableHookClient } from "./stableContextHooks.js";

export * from "./stableContextHooks.js";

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
  /** Where the reads are cached (tests). */
  cacheDir?: string;
}

export interface BuiltStableContext {
  text: string;
  data: StableContextData;
  /** Rendered from the cache or from a partial read, so the cache wants a refresh. */
  stale?: boolean;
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
  const lookbackDays = opts.mode === "team" ? 14 : 7;
  const limit = opts.mode === "team" ? 15 : 10;
  const feed = (async () => {
    const response = await fetch(`${siteUrl}/cli/feed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_token: config.auth_token,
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
    within(fetchOrgWhere(siteUrl, config.auth_token, opts.session, opts.cwd), budgetMs),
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
 * The name a terminal start's stable-feed.sh builds, with shell builtins only,
 * for its folder's block: mode, scope and the folder with every other character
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

interface DirBlockMeta {
  at: number;
  opts: Pick<BuildStableContextOptions, "mode" | "global" | "cwd">;
  data: StableContextData;
}

function dirBlockFiles(key: string, dir = stableCacheDir()) {
  return { text: path.join(dir, `rendered-dir-${key}.txt`), meta: path.join(dir, `rendered-dir-${key}.json`) };
}

async function hasDirBlock(opts: BuildStableContextOptions): Promise<boolean> {
  const key = opts.cwd ? dirBlockKey(opts.mode, opts.global, opts.cwd) : null;
  return !key || fs.promises.access(dirBlockFiles(key, opts.cacheDir).text).then(() => true, () => false);
}

/** Render a folder's block from its cache for terminal starts to print with no process to start. */
async function writeDirBlock(opts: BuildStableContextOptions, reads: StableReads): Promise<void> {
  if (!opts.cwd) return;
  const key = dirBlockKey(opts.mode, opts.global, opts.cwd);
  if (!key) return;
  const base = { mode: opts.mode, global: opts.global, cwd: opts.cwd };
  const built = await renderStableContext({ ...base, start: { budgetMs: 0, source: "startup" } },
    { ...reads, where: reads.where && whereForNewSession(reads.where, undefined, true) }, true);
  if (!built) return;
  const files = dirBlockFiles(key, opts.cacheDir);
  const text = `${dirBlockHeader(base.mode, base.global, base.cwd)}\n${wrapForClient("claude", built.text)}`;
  await publish(files.text, async () => {
    await writeJson(files.meta, { at: Date.now(), opts: base, data: built.data });
    await writeCache(files.text, text).catch(() => {});
  });
}

/** The warmer deletes a folder's block it has not refreshed for this long; the script prints any block it finds. */
const DIR_BLOCK_MAX_AGE_MS = 24 * 60 * 60_000;

/** A folder's block is re-read at most this often by the starts it served. */
const DIR_BLOCK_REFRESH_MS = 60_000;

/**
 * After stable-feed.sh printed a folder's block (`cast _stable-context-served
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

/** Refresh the caches recent starts used, so a directory that sat idle does not start cold. */
export async function warmStableCaches(config: StableContextConfig | null, dir = stableCacheDir(), now = Date.now()): Promise<number> {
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
    const refreshed = await fs.promises.stat(stamp).catch(() => null);
    if (refreshed && now - refreshed.mtimeMs < STABLE_WARM_EVERY_MS) continue;
    await refreshStableCache(config, { ...cached.opts, cacheDir: dir }, true);
    warmed++;
  }
  // Per-session leftovers: org reads, and blocks rendered for a launch whose hook never ran.
  // A folder's block the warmer no longer refreshes is past serving (stable-feed.sh serves a day at most).
  for (const name of (await fs.promises.readdir(dir)).filter((n) => n.startsWith("org-") || n.startsWith("rendered-"))) {
    const file = path.join(dir, name);
    const maxAge = name.startsWith("rendered-dir-") ? DIR_BLOCK_MAX_AGE_MS : SESSION_WHERE_MAX_AGE_MS;
    try { if (now - (await fs.promises.stat(file)).mtimeMs > maxAge) await fs.promises.rm(file, { force: true }); } catch {}
  }
  return warmed;
}

function renderedStableFile(conversationId: string, dir = stableCacheDir()): string | null {
  return /^[a-z0-9]+$/.test(conversationId) ? path.join(dir, `rendered-${conversationId}.txt`) : null;
}

/** How long a launch waits for its own session's org read before it renders from the cache. */
const LAUNCH_ORG_BUDGET_MS = 3_000;

/**
 * For a Claude session the daemon is about to launch: render its block now and
 * leave it where the SessionStart hook prints it with no process to start, then
 * record it. The session's own org read (its lead, its binding) is waited for
 * briefly; everything else renders from the cache, which is refreshed after.
 * Runs beside the launch, so it is usually done before Claude reaches its hooks;
 * when it is not, the hook builds the block itself.
 */
export async function prepareLaunchStableContext(config: StableContextConfig | null, opts: BuildStableContextOptions & { session: string }): Promise<void> {
  if (!config?.auth_token || !config?.convex_url || !(await servesFolder(config, opts))) return;
  const file = renderedStableFile(opts.session, opts.cacheDir);
  if (!file) return;
  const auth = { auth_token: config.auth_token, convex_url: config.convex_url, site_url: config.site_url };
  const scope = stableScope(auth, opts);
  const own = await within(fetchOrgWhere(scope.siteUrl, auth.auth_token, opts.session, opts.cwd), LAUNCH_ORG_BUDGET_MS);
  if (own) await writeSessionWhere(scope.sessionFile(opts.session), own);
  const built = await buildStableContext(config, { ...opts, start: { budgetMs: LAUNCH_ORG_BUDGET_MS, source: "startup", launched: true } });
  if (!built) return;
  try { await writeStableBlock(file, wrapForClient("claude", built.text)); } catch { return; }
  await Promise.all([
    recordStableContext(config, { conversation_id: opts.session, data: built.data }),
    built.stale ? refreshStableCache(config, opts) : null,
  ]);
}

/**
 * The most text a session-start hook may hand an agent. Claude Code delivers
 * hook output whole up to about 9.8KB; past that the agent sees a 2KB preview
 * and a file path, so everything after the opening lines is lost. 702 of 748
 * sessions in three days of 2026-10 were cut that way, and with them every
 * mod's and the org's instructions, which came last.
 */
export const STABLE_CONTEXT_BUDGET = 9_000; // bytes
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
    await touch(scope.file).catch(() => {});
    reads = { ...cached.reads };
    stale = true;
    const own = opts.session ? await readTimed<{ where: OrgWhere }>(scope.sessionFile(opts.session)) : null;
    if (own && Date.now() - own.at <= SESSION_WHERE_MAX_AGE_MS) reads.where = own.where;
    else if (opts.start?.source && opts.start.source !== "startup") {
      // A resumed session has a title, a binding and perhaps a lead of its own: ask, briefly.
      reads.where = (await within(fetchOrgWhere(scope.siteUrl, auth.auth_token, opts.session, opts.cwd), opts.start.budgetMs))
        ?? (reads.where && whereForNewSession(reads.where, opts.session));
    } else reads.where = reads.where && whereForNewSession(reads.where, opts.session, !opts.start?.launched);
  } else {
    reads = await liveStableReads(auth, opts, opts.start?.budgetMs);
    stale = !!opts.start && (!reads.feed || !reads.mods || !reads.pool || !reads.where);
    if (opts.start && !stale) await publish(scope.file, async () => saveScope(scope.file, opts, reads, await readJson<StableCacheFile>(scope.file), false));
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
    const prioritiesBlock = prioritiesContextOf(reads.where);
    const orgBlock = `${reads.where?.roles?.length ? `\n\n${orgContextBlock(reads.where)}` : ""}${prioritiesBlock ? `\n\n${prioritiesBlock}` : ""}`;
    if (prioritiesBlock) {
      const { notePrioritiesOn } = await import("./prioritiesOn.js");
      await notePrioritiesOn();
    }
    // The session's project (session-projects.md SP6). After compaction or a
    // resume the task context hook brings it back, so it is not printed twice.
    // Its instructions give way to fit the budget beside the org, mods and
    // flows; the whole text stays one command away (cast project show).
    const project = reads.where?.project_context;
    const rest = `${reads.mods ?? ""}${!reads.pool || reads.pool.flowsOn === false ? "" : await flowsLine(opts.cwd, reads.pool.rows, reads.pool.defaultFlow, !!reads.pool.undecided, reads.pool.retired)}`;
    let projectBlock = "";
    if (project && !restoresTaskContext(opts.start?.source)) {
      projectBlock = `\n\n${fitProjectContextBlock(project, STABLE_CONTEXT_BUDGET - PROJECT_FEED_RESERVE - Buffer.byteLength(orgBlock + rest))}`;
    }
    const lead = `${orgBlock}${projectBlock}${rest}`.trim();
    const result = reads.feed;
    if (!result && !lead) return undefined;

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
      data: { mode: opts.mode, global: opts.global, injected_at: Date.now(), items, org: text.includes("<org-context"), bytes: Buffer.byteLength(text) },
      ...(stale ? { stale: true } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Where the session sits in the org (shared/contracts/orgWhere), or null when the read fails. `cwd` is the session's
 * folder: before its row has synced, the folder's rules say which org it is in, never the person's active team.
 */
async function fetchOrgWhere(siteUrl: string, apiToken: string, session?: string, cwd?: string): Promise<OrgWhere | null> {
  const response = await fetch(`${siteUrl}/cli/org/where`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: apiToken, session, ...(cwd ? { cwd } : {}) }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) return null;
  const where = (await response.json()) as OrgWhere | null;
  return Array.isArray(where?.roles) ? where : null;
}

/**
 * One line naming the flows a change made here can run through (docs/architecture/flows.md FL7), read from this
 * checkout's pool with no network. Kept to one line: it rides the same 9000-byte budget the feed gives way to.
 */
export async function flowsLine(cwd?: string, pushed: ReadonlyArray<PushedPoolRow> = [], defaultFlow?: string | null, undecided = false, retired: ReadonlyArray<string> = []): Promise<string> {
  try {
    // The pool's parser and templates load only here, so the CLI and the daemon don't carry them on every start.
    const [{ poolFlows, unretired, workspaceDefaultFlow }, { safeStartFactsAsync }, { CHANGE_FLOW_SLUG, flowPathWords, workspacePool }] = await Promise.all([import("./workflow/flowPool.js"), import("./workflow/startFacts.js"), import("@codecast/shared/contracts/flowPool")]);
    const dir = cwd ?? process.cwd();
    // The team's pool: the personal Ship is never named here (the run decides it, directoryTeam.ts).
    const pool = workspacePool(unretired(poolFlows(dir, null, pushed, undefined, await safeStartFactsAsync(dir)), retired), false).filter((f) => f.takes.includes("branch") && !f.errors.length);
    // The flow a nameless `cast flow run` runs, by the same rule.
    const lead = workspaceDefaultFlow(pool, defaultFlow);
    if (!lead) return "";
    const segments = pool.filter((f) => f !== lead && f.kind === "segment").map((f) => f.slug);
    const lines = pool.filter((f) => f !== lead && f.kind === "line").map((f) => f.slug);
    const parts = [
      // A checkout no team rule reads as the team's: the run decides how its change ships, so the line does not say.
      undecided && lead.slug === CHANGE_FLOW_SLUG && lead.where === "shipped"
        ? "the default is change (Ship: `cast flow run change` decides when it runs how this checkout's change ships)"
        : `the default is ${lead.slug} (${flowPathWords(lead).path})`,
      ...(segments.length ? [`the segments ${segments.join(", ")} each run one part of a change`] : []),
      ...(lines.length ? [`${lines.join(", ")} ${lines.length === 1 ? "is another whole line" : "are other whole lines"}`] : []),
    ];
    return `\n\n<flows>A finished change goes through a flow from the pool before it ships: ${parts.join("; ")}. \`cast flow run\` sends this session's own edits through the default (\`--task ct-N\` a task's branch), \`cast flow run <flow>\` through another, and \`cast flow show <flow>\` says what each step does. When this session owns its change, the flow it ships through is part of the work: if a step missed what it should have caught, made you wait or redo work for nothing, or a check that does not exist would have caught a problem you hit, say what you would change, and make the change with \`cast flow edit\` when it is small and clearly right (it ships through the flow like any change). When nothing got in the way, say nothing about the flow; a session whose brief gives it a fixed job, such as a station or a review, keeps to that job.</flows>`;
  } catch {
    return "";
  }
}

/** Report this checkout's own flows (workflow/repoFlowsReport.ts) when they changed since this machine last did. */
async function sendRepoFlows(siteUrl: string, apiToken: string, cwd?: string): Promise<null> {
  // The parser loads only here, as for flowsLine.
  const { reportRepoFlows, reportDefaultBranchFlows } = await import("./workflow/repoFlowsReport.js");
  const post = (route: string) => async (report: object) => {
    const response = await fetch(`${siteUrl}/cli/repo-flows/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: apiToken, ...report }),
      signal: AbortSignal.timeout(10_000),
    });
    const result = (await response.json().catch(() => null)) as { ok?: boolean } | null;
    return response.ok && !!result?.ok;
  };
  const marks = path.join(defaultConfigDir(), "repo-flows");
  await reportRepoFlows(cwd ?? process.cwd(), post("report"), marks);
  // The default branch's too, which the Flows page shows however far behind this checkout is.
  await reportDefaultBranchFlows(cwd ?? process.cwd(), post("default-branch"), marks);
  return null;
}

/** The team pool's published flows for a directory: its mapped team's, else none (session start reads no other
 *  team's). `flowsOn` says whether that workspace has the Flows feature on; undefined when the read failed or the
 *  server predates the flag, which leaves the line as it was. `defaultFlow` is the default flow that team set.
 *  `undecided` says the directory may ship through the personal Ship, which only the run itself decides (directoryTeam.ts). */
async function fetchDirectoryPool(siteUrl: string, apiToken: string, cwd?: string): Promise<{ rows: PushedPoolRow[]; flowsOn?: boolean; defaultFlow?: string | null; retired: string[]; undecided: boolean } | null> {
  // Loaded here, off the boot graph.
  const where = await (await import("./directoryTeam.js")).sessionStartWorkspace(siteUrl, apiToken, cwd ?? process.cwd());
  const team = where?.ownsDefault && where.ws.kind === "team" ? where.ws.teamId : null;
  const response = await fetch(`${siteUrl}/cli/workflows/pool`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: apiToken, ...(team ? { team_id: team } : {}) }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await response.json()) as { flows?: PushedPoolRow[]; flows_on?: boolean; default_flow?: string | null; retired_flows?: string[] };
  if (!response.ok) return null;
  return { rows: team ? data.flows ?? [] : [], flowsOn: typeof data.flows_on === "boolean" ? data.flows_on : undefined, defaultFlow: team ? data.default_flow ?? null : null, retired: team ? data.retired_flows ?? [] : [], undecided: !!where?.personal };
}

/**
 * What the mods running for this person ask of agents in this project (their
 * objects, their blocks, their own instructions), as a block to follow the
 * org context, "" when none apply, or null when the read fails. A team's mod applies
 * only in that team's projects.
 */
async function fetchModsGuide(siteUrl: string, apiToken: string, cwd?: string): Promise<string | null> {
  const response = await fetch(`${siteUrl}/cli/mods/guide`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: apiToken, ...(cwd ? { project_path: cwd } : {}) }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) return null;
  const res = (await response.json()) as any;
  const text = res?.mods ? formatModGuide(res.mods) : "";
  return text ? `\n\n<mods>\nMods running for you add these to codecast. Use them where they fit.\n\n${text}\n</mods>` : "";
}

/** Report what was injected so the web can render it as cards. Keyed by conversation_id when the daemon exported it, else by the agent session id (the server spools records that arrive first). Fire-and-forget. */
export async function recordStableContext(
  config: StableContextConfig | null,
  payload: { session_id?: string; conversation_id?: string; data: StableContextData },
): Promise<void> {
  if (!config?.auth_token || !config?.convex_url) return;
  if (!payload.session_id && !payload.conversation_id) return;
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
): Promise<void> {
  // Hook payload on stdin: { session_id, cwd, source, ... }. Manual TTY runs
  // have no payload — fall back to process.cwd() and record by nothing.
  // Cursor's sessionStart payload has no cwd; it names workspace_roots instead.
  let payload: { session_id?: string; cwd?: string; source?: string; workspace_roots?: string[]; cursor_version?: string } = {};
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

  const workspaceRoot = Array.isArray(payload.workspace_roots) ? payload.workspace_roots[0] : undefined;
  const buildOpts: BuildStableContextOptions = {
    mode: launch.mode,
    global: launch.global,
    exclude: launch.exclude,
    cwd: payload.cwd || workspaceRoot || process.cwd(),
    session: launch.conversationId || payload.session_id,
  };
  const built = await buildStableContext(config, { ...buildOpts, start: { budgetMs: STABLE_COLD_BUDGET_MS, source: payload.source, launched: !!launch.conversationId } });
  if (!built) return;

  await new Promise<void>((resolve) => process.stdout.write(wrapForClient(client, built.text), () => resolve()));
  // The agent waits for this process to exit, so what follows the injection
  // runs in a detached child: the record of what was injected (the web renders
  // it as cards at the top of the conversation; the daemon-exported
  // conversation id avoids a lookup race, and terminal-started sessions fall
  // back to the agent session id, which the server spools until the
  // conversation registers), and a refresh of the cache this start read.
  await startStableContextAfter({
    record: { conversation_id: launch.conversationId, session_id: payload.session_id, data: built.data },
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
