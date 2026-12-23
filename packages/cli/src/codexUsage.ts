// Codex (ChatGPT) usage snapshots — the OpenAI half of the top bar's model
// usage meter. Two sources, merged:
//
// 1. `codex app-server` → `account/rateLimits/read`: the authoritative live
//    reading — every limit window (base weekly + model-scoped ids), credits
//    balance, plan, and available rate-limit reset credits. A short-lived
//    app-server is spawned per refresh (one JSON-RPC round trip, then killed).
// 2. Rollout logs (~/.codex/sessions/**/rollout-*.jsonl): the API has no
//    per-model breakdown, so the week's model mix — what lets the web
//    emphasize the user's frontier model (e.g. GPT-5.6-Sol) the way the
//    Claude meter emphasizes its model-scoped window — is aggregated from
//    each session's `token_count` events. The same events carry `rate_limits`
//    blocks, which double as the fallback when the RPC fails (binary missing,
//    logged out, transient error).
//
// Cost discipline: a week of rollouts can be hundreds of MB. We keep a
// per-file cache (~/.codecast/codex-usage-cache.json) keyed by mtime+size and
// only tail-read files that changed since the last refresh.

import * as fs from "fs";
import * as path from "path";
import { spawn } from "./proc.js";
import { agentSpawnPath } from "./agentSpawnPath.js";
import { defaultConfigDir } from "./config/configDir.js";
import { machineCodexHome } from "./codexAuthDecode.js";

export interface CodexUsageWindow {
  percent: number;
  resets_at?: number; // epoch ms
}

export interface CodexModelUsage {
  model: string; // raw slug, e.g. "gpt-5.6-sol"
  label: string; // display, e.g. "Sol"
  tokens: number; // cumulative total_tokens over the window
  share: number; // 0-100 share of all Codex tokens in the window
}

export interface CodexUsageSnapshot {
  fetched_at: number;
  plan_type?: string; // e.g. "prolite"
  session?: CodexUsageWindow; // sub-24h window when the plan has one
  weekly?: CodexUsageWindow; // 7d window (limit_id "codex" primary)
  scoped?: { label: string; percent: number; resets_at?: number }[]; // model-scoped limits (limit_name set)
  credits?: { has_credits: boolean; unlimited?: boolean; balance?: string };
  reset_credits?: { available: number }; // grantable "full reset" credits
  models?: CodexModelUsage[]; // trailing 7d, sorted by tokens desc
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
// The two window durations ChatGPT reports: a five-hour session bucket and a
// seven-day one. Tolerance absorbs the one-minute drift older Codex builds
// report without swallowing any other duration.
const SESSION_WINDOW_MINUTES = 300;
const WEEKLY_WINDOW_MINUTES = 7 * 24 * 60;
const WINDOW_DURATION_TOLERANCE_MINUTES = 1;
// How much of a rollout file's tail we scan. token_count events recur every
// turn, so the info we need is always near the end.
const TAIL_BYTES = 256 * 1024;
// How many most-recent files to scan for rate_limits (the newest event wins,
// but a just-started session may not have emitted one yet).
const RATE_LIMIT_FILE_CANDIDATES = 4;

export function codexHome(): string {
  return machineCodexHome();
}

function cachePath(): string {
  const dir = defaultConfigDir();
  return path.join(dir, "codex-usage-cache.json");
}

/** "gpt-5.6-sol" → "Sol", "GPT-5.3-Codex-Spark" → "Spark", "gpt-5.4" → "GPT-5.4".
 * Codename suffixes (Sol, Luna, Terra, Spark…) are how users refer to these
 * models, so a bare codename beats the full slug in a 5px meter row. */
export function prettyCodexModel(name: string): string {
  const parts = name.split(/[-\s]+/).filter(Boolean);
  const last = parts[parts.length - 1] ?? name;
  const generic = new Set(["codex", "mini", "auto", "review", "high", "low"]);
  if (/^[a-zA-Z]+$/.test(last) && !generic.has(last.toLowerCase())) {
    return last[0].toUpperCase() + last.slice(1).toLowerCase();
  }
  return parts.map((p) => (/^gpt$/i.test(p) ? "GPT" : p[0].toUpperCase() + p.slice(1))).join("-");
}

// ---- shared limit fold ------------------------------------------------------

/** One rate-limit window in the canonical shape every wire format normalizes
 * into. `resets_at` is epoch SECONDS, as all three sources send it. */
export interface CanonicalWindow {
  used_percent?: number;
  window_minutes?: number;
  resets_at?: number;
}

/** One rate limit in the canonical shape every wire format normalizes into.
 * The two windows keep their slots rather than collapsing into an array: when
 * a duration is missing, position is the only thing left to classify them by. */
export interface CanonicalLimit {
  limit_id?: string;
  limit_name?: string | null;
  plan_type?: string | null;
  primary?: CanonicalWindow | null;
  secondary?: CanonicalWindow | null;
  credits?: { has_credits?: boolean; unlimited?: boolean; balance?: string | null } | null;
}

/** Codex writes a zeroed block (`used_percent` 0, `resets_at` 0) when it has
 * no reading yet — that is the absence of a window, not an empty one. A real
 * 0% used window always carries a reset time. */
export function isCodexWindowFilled(
  w?: { percent: number; resets_at?: number } | null,
): w is { percent: number; resets_at?: number } {
  return !!w && !(w.percent === 0 && !w.resets_at);
}

/** A window worth showing: it carries a real used_percent, and is not the
 * zeroed placeholder Codex emits when it has no reading. */
function mappable(w: CanonicalWindow | null | undefined): CanonicalWindow | null {
  if (!w || typeof w.used_percent !== "number" || !Number.isFinite(w.used_percent)) return null;
  if (w.resets_at === 0 || (w.used_percent === 0 && !w.resets_at)) return null;
  return w;
}

function windowKind(w: CanonicalWindow): "session" | "weekly" | null {
  const mins = w.window_minutes;
  if (typeof mins !== "number" || !Number.isFinite(mins)) return null;
  if (Math.abs(mins - SESSION_WINDOW_MINUTES) <= WINDOW_DURATION_TOLERANCE_MINUTES) return "session";
  if (Math.abs(mins - WEEKLY_WINDOW_MINUTES) <= WINDOW_DURATION_TOLERANCE_MINUTES) return "weekly";
  return null;
}

/**
 * Sort a limit's two windows into the session bar and the weekly bar.
 *
 * Duration decides: 300 minutes is the session window, 10080 the weekly one
 * (one minute of tolerance, because older Codex buckets are off by that much).
 * A duration that matches neither — or is missing entirely, as it is on some
 * rollout-log readings — falls back to position, which is what the wire format
 * has always meant by "primary" and "secondary".
 */
function classifyCodexWindows(limit: {
  primary?: CanonicalWindow | null;
  secondary?: CanonicalWindow | null;
}): { session: CanonicalWindow | null; weekly: CanonicalWindow | null } {
  const primary = mappable(limit.primary);
  const secondary = mappable(limit.secondary);
  let session: CanonicalWindow | null = null;
  let weekly: CanonicalWindow | null = null;
  for (const w of [primary, secondary]) {
    if (!w) continue;
    const kind = windowKind(w);
    if (kind === "session" && !session) session = w;
    else if (kind === "weekly" && !weekly) weekly = w;
  }
  if (!session && primary && windowKind(primary) === null) session = primary;
  if (!weekly && secondary && windowKind(secondary) === null) weekly = secondary;
  return { session, weekly };
}

/** Fold canonical limits into the limit-window half of a snapshot: plan-type
 * capture, model-scoped rows, session/weekly routing, credits merge. */
export function foldCodexLimits(limits: CanonicalLimit[], now: number): Omit<CodexUsageSnapshot, "models"> {
  const snap: Omit<CodexUsageSnapshot, "models"> = { fetched_at: now };
  const toWindow = (w: CanonicalWindow) => ({
    percent: Math.max(0, Math.min(100, w.used_percent ?? 0)),
    // resets_at arrives in epoch seconds; 0 means "unknown".
    ...(w.resets_at ? { resets_at: w.resets_at * 1000 } : {}),
  });
  for (const rl of limits) {
    if (rl.plan_type && !snap.plan_type) snap.plan_type = rl.plan_type;
    if (rl.limit_name) {
      // Model-scoped limit (e.g. "GPT-5.3-Codex-Spark"): one labeled row.
      // Prefer the weekly-length window when both exist — the 5h bucket is
      // that model's session, and putting it on the scoped row hid the week.
      const { session, weekly } = classifyCodexWindows(rl);
      const w = weekly ?? session;
      if (w) (snap.scoped ??= []).push({ label: prettyCodexModel(rl.limit_name), ...toWindow(w) });
    } else {
      const { session, weekly } = classifyCodexWindows(rl);
      if (session) snap.session = toWindow(session);
      // Prefer the base "codex" limit for the weekly bar over exotic ids.
      if (weekly && (!snap.weekly || rl.limit_id === "codex")) snap.weekly = toWindow(weekly);
    }
    const c = rl.credits;
    if (c && (c.has_credits || c.unlimited || (c.balance && c.balance !== "0"))) {
      snap.credits = {
        has_credits: c.has_credits === true,
        ...(c.unlimited !== undefined ? { unlimited: c.unlimited } : {}),
        ...(c.balance != null ? { balance: c.balance } : {}),
      };
    }
  }
  snap.scoped?.sort((a, b) => b.percent - a.percent);
  return snap;
}

// ---- account/rateLimits/read (app-server RPC) ------------------------------

/** The RPC's camelCase window in the canonical (snake_case) shape. */
function toCanonicalRpcWindow(w: any): CanonicalWindow | null {
  return w && typeof w === "object"
    ? { used_percent: w.usedPercent, window_minutes: w.windowDurationMins, resets_at: w.resetsAt }
    : null;
}

/** Parse the `account/rateLimits/read` result (camelCase wire shape) into the
 * limit-window half of a snapshot. `rateLimitsByLimitId` carries every window
 * at once; the top-level `rateLimits` is the base "codex" limit and the only
 * field older binaries return. */
export function parseRateLimitsReadResult(
  result: any,
  now: number,
): Omit<CodexUsageSnapshot, "models"> | null {
  if (!result || typeof result !== "object") return null;
  const byId: Record<string, any> =
    result.rateLimitsByLimitId && typeof result.rateLimitsByLimitId === "object"
      ? result.rateLimitsByLimitId
      : result.rateLimits
        ? { [result.rateLimits.limitId ?? "codex"]: result.rateLimits }
        : {};
  if (Object.keys(byId).length === 0) return null;

  const limits: CanonicalLimit[] = [];
  for (const rl of Object.values(byId)) {
    if (!rl || typeof rl !== "object") continue;
    limits.push({
      limit_id: rl.limitId,
      limit_name: rl.limitName,
      plan_type: rl.planType,
      primary: toCanonicalRpcWindow(rl.primary),
      secondary: toCanonicalRpcWindow(rl.secondary),
      credits: rl.credits
        ? {
            has_credits: rl.credits.hasCredits,
            ...(rl.credits.unlimited !== undefined ? { unlimited: rl.credits.unlimited } : {}),
            ...(rl.credits.balance != null ? { balance: rl.credits.balance } : {}),
          }
        : undefined,
    });
  }
  const snap = foldCodexLimits(limits, now);
  // Grantable "full reset" credits exist only on the RPC shape — the rollout
  // fallback never populates reset_credits.
  const available = result.rateLimitResetCredits?.availableCount;
  if (typeof available === "number" && available > 0) snap.reset_credits = { available };
  return snap;
}

/** A usage probe's process: `ended` resolves once it has exited, `kill` ends it for good. */
interface LiveProbe { ended: Promise<void>; kill: () => void }

/** Probe processes alive now, by the home they run in (resolved path). A probe is a `codex app-server` of its
 *  own and can rotate the grant's refresh token, so a profile's pool server must not start in a home while one
 *  lives there (two processes, one refresh token). */
const probesAlive = new Map<string, Set<LiveProbe>>();

/** Undefined when no usage probe is running in `home`, else a promise that resolves once none is. A probe that
 *  outlives `boundMs` is killed (SIGKILL, which it cannot ignore) and waited for, so when this resolves no probe
 *  for `home` is still running: a delivery is not blocked on a probe that will not die, and the profile's server
 *  never runs next to one. */
export function codexHomeProbesEnded(home: string, boundMs = 10_000): Promise<void> | undefined {
  const key = path.resolve(home);
  if (!probesAlive.get(key)?.size) return undefined;
  return (async () => {
    const deadline = Date.now() + boundMs;
    // A probe started while waiting joins: look again until none is left.
    for (let alive = probesAlive.get(key); alive?.size; alive = probesAlive.get(key)) {
      const left = deadline - Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (left > 0) {
        const bound = new Promise<void>((resolve) => { timer = setTimeout(resolve, left); });
        await Promise.race([Promise.all([...alive].map((p) => p.ended)), bound]);
        clearTimeout(timer);
      } else {
        const stuck = [...alive];
        for (const probe of stuck) probe.kill();
        await Promise.all(stuck.map((p) => p.ended));
      }
    }
  })();
}

/** The account's rate limits, or null on any failure (missing binary, logged
 * out, timeout): callers fall back to rollout logs. */
export function fetchRateLimitsViaAppServer(opts: { codexBinary?: string; timeoutMs?: number; codexHome?: string } = {}): Promise<any | null> {
  return codexAppServerRequest("account/rateLimits/read", {}, opts);
}

/** One JSON-RPC round trip against a short-lived `codex app-server`:
 * initialize → `method` → kill. Resolves null on any failure. */
export function codexAppServerRequest(
  method: string,
  params: Record<string, unknown>,
  opts: { codexBinary?: string; timeoutMs?: number; codexHome?: string } = {},
): Promise<any | null> {
  const binary = opts.codexBinary ?? "codex";
  const timeoutMs = opts.timeoutMs ?? 20_000;
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(binary, ["app-server"], {
        stdio: ["pipe", "pipe", "ignore"],
        env: {
          ...process.env,
          // Point the probe at a saved profile's auth snapshot instead of the
          // machine's active login (multi-account metering). Verified: the
          // app-server honors CODEX_HOME, and its initialize response echoes
          // the home it used. Probe the ACTIVE login without this override —
          // a probe can refresh tokens, and refreshing from a copy can rotate
          // the refresh token out from under the real login. For dormant
          // snapshots, copy a rewritten auth.json back to the profile store.
          ...(opts.codexHome ? { CODEX_HOME: opts.codexHome } : {}),
          PATH: agentSpawnPath(),
        },
      });
    } catch {
      return resolve(null);
    }
    if (opts.codexHome) {
      const key = path.resolve(opts.codexHome);
      const probe: LiveProbe = {
        ended: new Promise<void>((over) => {
          child.once("exit", () => over());
          child.once("error", () => over());
        }).then(() => {
          const alive = probesAlive.get(key);
          alive?.delete(probe);
          if (alive && !alive.size) probesAlive.delete(key);
        }),
        kill: () => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already gone */
          }
        },
      };
      let alive = probesAlive.get(key);
      if (!alive) probesAlive.set(key, (alive = new Set()));
      alive.add(probe);
    }
    let buf = "";
    let done = false;
    const finish = (value: any | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      resolve(value);
    };
    const handleLine = (line: string) => {
      try {
        const msg = JSON.parse(line);
        if (msg.id === 1) {
          child.stdin!.write(
            JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }) + "\n",
          );
        } else if (msg.id === 2) {
          finish(msg.error ? null : (msg.result ?? null));
        }
      } catch {
        /* notification or partial line */
      }
    };
    const drain = () => {
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        handleLine(line);
      }
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    child.on("error", () => finish(null));
    // Drain leftover bytes before giving up: app-server often writes the
    // result and exits in the same tick, and `exit` can beat the last `data`.
    child.on("exit", () => {
      drain();
      if (buf.trim()) handleLine(buf);
      finish(null);
    });
    child.stdout!.on("data", (d) => {
      buf += d.toString();
      drain();
    });
    child.stdin!.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "codecast", title: "Codecast Daemon", version: "1.0.0" } },
      }) + "\n",
    );
  });
}

// ---- rate_limits parsing (rollout-log fallback) ----------------------------

interface RawRateLimit {
  limit_id?: string;
  limit_name?: string | null;
  primary?: { used_percent?: number; window_minutes?: number; resets_at?: number } | null;
  secondary?: { used_percent?: number; window_minutes?: number; resets_at?: number } | null;
  credits?: { has_credits?: boolean; unlimited?: boolean; balance?: string | null } | null;
  plan_type?: string | null;
}

/** Fold the newest rate_limits reading per limit_id into a snapshot. */
export function snapshotFromRateLimits(
  latest: Map<string, { at: number; rl: RawRateLimit }>,
  now: number,
): Omit<CodexUsageSnapshot, "models"> {
  const limits: CanonicalLimit[] = [];
  for (const { rl } of latest.values()) {
    limits.push({
      limit_id: rl.limit_id,
      limit_name: rl.limit_name,
      plan_type: rl.plan_type,
      primary: rl.primary,
      secondary: rl.secondary,
      // Rollout events carry credits on the base limit only; a scoped limit's
      // credits block (if any) has always been ignored here.
      credits: rl.limit_name ? undefined : rl.credits,
    });
  }
  return foldCodexLimits(limits, now);
}

/** Scan raw jsonl text for token_count events; returns the newest rate_limits
 * per limit_id plus the last cumulative token total and model slug seen. */
export function scanRolloutText(text: string): {
  rateLimits: Map<string, { at: number; rl: RawRateLimit }>;
  totalTokens?: number;
  model?: string;
} {
  const rateLimits = new Map<string, { at: number; rl: RawRateLimit }>();
  let totalTokens: number | undefined;
  let model: string | undefined;
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue; // partial first line from a tail read
    const hasRl = line.includes('"rate_limits"');
    const hasTok = line.includes('"total_token_usage"');
    const hasModel = line.includes('"model"');
    if (!hasRl && !hasTok && !hasModel) continue;
    let d: any;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    const payload = d?.payload;
    if (!payload) continue;
    const at = Date.parse(d.timestamp ?? "") || 0;
    const rl: RawRateLimit | undefined = payload.rate_limits;
    if (rl?.limit_id !== undefined || rl?.primary || rl?.credits) {
      const key = rl.limit_id ?? "";
      const prev = rateLimits.get(key);
      if (!prev || at >= prev.at) rateLimits.set(key, { at, rl });
    }
    const total = payload.info?.total_token_usage?.total_tokens;
    if (typeof total === "number") totalTokens = total;
    // turn_context / thread_settings carry the session's model slug.
    const m = payload.model ?? payload.thread_settings?.model;
    if (typeof m === "string" && m) model = m;
  }
  return { rateLimits, totalTokens, model };
}

// ---- file walking + cache --------------------------------------------------

interface CachedFile {
  mtime: number;
  size: number;
  model?: string;
  tokens?: number;
}

interface UsageCacheFile {
  files: Record<string, CachedFile>;
}

function readCache(): UsageCacheFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath(), "utf-8"));
    if (parsed && typeof parsed.files === "object") return parsed;
  } catch {
    /* first run / corrupt cache — rebuild */
  }
  return { files: {} };
}

function readTail(filePath: string, bytes: number): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(bytes, size);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf-8");
  } finally {
    fs.closeSync(fd);
  }
}

/** Rollout files modified within the trailing week, newest first. Sessions are
 * sharded as sessions/YYYY/MM/DD/*.jsonl; we prune by directory date before
 * statting so an old archive costs nothing. */
function listRecentRolloutFiles(now: number): { path: string; mtime: number; size: number }[] {
  const root = path.join(codexHome(), "sessions");
  const cutoff = now - WEEK_MS;
  const out: { path: string; mtime: number; size: number }[] = [];
  let years: string[];
  try {
    years = fs.readdirSync(root).filter((d) => /^\d{4}$/.test(d));
  } catch {
    return out; // no codex install
  }
  for (const y of years) {
    const yDir = path.join(root, y);
    for (const m of safeReaddir(yDir).filter((d) => /^\d{2}$/.test(d))) {
      const mDir = path.join(yDir, m);
      for (const day of safeReaddir(mDir).filter((d) => /^\d{2}$/.test(d))) {
        // Day-directory date + 2d slack vs cutoff — cheap prune, mtime decides.
        const dayMs = Date.parse(`${y}-${m}-${day}T00:00:00Z`);
        if (!Number.isFinite(dayMs) || dayMs < cutoff - 2 * 24 * 60 * 60 * 1000) continue;
        const dDir = path.join(mDir, day);
        for (const f of safeReaddir(dDir)) {
          if (!f.endsWith(".jsonl")) continue;
          const p = path.join(dDir, f);
          try {
            const st = fs.statSync(p);
            if (st.mtimeMs >= cutoff) out.push({ path: p, mtime: st.mtimeMs, size: st.size });
          } catch {
            /* raced a deletion */
          }
        }
      }
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** Build the full snapshot: newest rate limits + per-model week aggregation.
 * Returns null when there's no Codex install (or no recent activity). */
export function collectCodexUsageSnapshot(now = Date.now()): CodexUsageSnapshot | null {
  const files = listRecentRolloutFiles(now);
  if (files.length === 0) return null;

  const cache = readCache();
  const nextFiles: Record<string, CachedFile> = {};
  const latestRl = new Map<string, { at: number; rl: RawRateLimit }>();

  files.forEach((f, idx) => {
    const cached = cache.files[f.path];
    const fresh = cached && cached.mtime === f.mtime && cached.size === f.size;
    // The newest few files always get a tail read for rate_limits — those are
    // point-in-time readings, not per-file facts, so the cache can't serve them.
    if (fresh && idx >= RATE_LIMIT_FILE_CANDIDATES) {
      nextFiles[f.path] = cached;
      return;
    }
    let scanned: ReturnType<typeof scanRolloutText>;
    try {
      scanned = scanRolloutText(readTail(f.path, TAIL_BYTES));
    } catch {
      if (cached) nextFiles[f.path] = cached;
      return;
    }
    if (idx < RATE_LIMIT_FILE_CANDIDATES) {
      for (const [k, v] of scanned.rateLimits) {
        const prev = latestRl.get(k);
        if (!prev || v.at >= prev.at) latestRl.set(k, v);
      }
    }
    nextFiles[f.path] = {
      mtime: f.mtime,
      size: f.size,
      model: scanned.model ?? cached?.model,
      tokens: scanned.totalTokens ?? cached?.tokens,
    };
  });

  try {
    fs.mkdirSync(path.dirname(cachePath()), { recursive: true });
    fs.writeFileSync(cachePath(), JSON.stringify({ files: nextFiles }), { mode: 0o644 });
  } catch {
    /* cache is an optimization; never fail the snapshot over it */
  }

  const snap: CodexUsageSnapshot = snapshotFromRateLimits(latestRl, now);

  // Per-model aggregation over the window. total_token_usage is cumulative per
  // session, so the last reading per file is that session's total.
  const byModel = new Map<string, number>();
  for (const f of Object.values(nextFiles)) {
    if (!f.model || !f.tokens) continue;
    byModel.set(f.model, (byModel.get(f.model) ?? 0) + f.tokens);
  }
  const grand = [...byModel.values()].reduce((a, b) => a + b, 0);
  if (grand > 0) {
    snap.models = [...byModel.entries()]
      .map(([model, tokens]) => ({
        model,
        label: prettyCodexModel(model),
        tokens,
        share: Math.round((tokens / grand) * 100),
      }))
      .sort((a, b) => b.tokens - a.tokens);
  }
  return snap;
}

// ---- daemon-facing refresh + getter ----------------------------------------

let lastComputed: { at: number; snap: CodexUsageSnapshot | null } | null = null;

/** Full refresh: authoritative limit windows from the app-server RPC, model
 * mix (and, on RPC failure, limit windows too) from the rollout logs. Updates
 * the module cache the heartbeat getter reads. Never throws. */
export async function refreshCodexUsageSnapshot(
  opts: {
    now?: number;
    rpcFetch?: () => Promise<any | null>; // test seam
  } = {},
): Promise<CodexUsageSnapshot | null> {
  const now = opts.now ?? Date.now();
  let logsSnap: CodexUsageSnapshot | null = null;
  try {
    logsSnap = collectCodexUsageSnapshot(now);
  } catch {
    /* unreadable logs — RPC alone can still carry the windows */
  }
  let rpcSnap: Omit<CodexUsageSnapshot, "models"> | null = null;
  // No local rollouts AND no probe target → machine doesn't use Codex; skip
  // spawning a binary that would just fail.
  if (logsSnap || fs.existsSync(codexHome())) {
    try {
      const result = await (opts.rpcFetch ?? fetchRateLimitsViaAppServer)();
      rpcSnap = parseRateLimitsReadResult(result, now);
    } catch {
      /* fall back to logsSnap */
    }
  }
  const snap: CodexUsageSnapshot | null = rpcSnap
    ? { ...rpcSnap, ...(logsSnap?.models ? { models: logsSnap.models } : {}) }
    : logsSnap;
  lastComputed = { at: now, snap };
  return snap;
}

/** Heartbeat payload: the latest refreshed snapshot. Freshness is owned by the
 * daemon's periodic refreshCodexUsageSnapshot; the one synchronous fallback
 * here (logs-only) covers the beats before the first async refresh lands, so
 * a just-started daemon isn't empty. Never throws. */
export function getCodexUsageHeartbeatPayload(now = Date.now()): CodexUsageSnapshot | undefined {
  if (!lastComputed) {
    try {
      lastComputed = { at: now, snap: collectCodexUsageSnapshot(now) };
    } catch {
      lastComputed = { at: now, snap: null };
    }
  }
  return lastComputed.snap ?? undefined;
}

/** Test seam. */
export function resetCodexUsageCacheForTests(): void {
  lastComputed = null;
}
