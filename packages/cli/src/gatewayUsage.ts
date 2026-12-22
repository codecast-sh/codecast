// Usage windows of the subscription gateways a Claude provider profile can
// point at (OpenCode Go, Kimi Code). Runs in the daemon, on this machine:
//
// - The endpoint a profile's settings name decides which gateway it is
//   (gatewayProfile.ts: exact host and path prefix, https only). That is the
//   only thing read from the profile. The daemon never reads a profile's token
//   (ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY), which keeps #507's rule.
// - The key is the profile's usage key, set with `cast usage key set` and kept
//   in usage-keys.json (usageKeys.ts, 0600). It is read from that file only,
//   held in memory for one request, and sent as a Bearer header to the
//   gateway's fixed usage URL below, never to a URL taken from a profile. It is
//   never logged, never in an error or a reason, never in the cache, never on a
//   command line and never sent to the codecast backend, which does not fetch
//   these URLs either.
// - What reaches ~/.codecast/gateway-usage.json is percents and reset times,
//   or the reason a reading is unknown. `cast usage` reads that file and never
//   touches a gateway itself.
// - A failure, a timeout, an oversized or unexpected answer is recorded as
//   unknown with a fixed reason. It is never turned into 0% or 100%.

import * as fs from "fs";
import * as path from "path";
import { atomicWriteFile } from "./atomicWrite.js";
import { collectClaudeProviderProfileDirs } from "./claudeProfileInventory.js";
import { defaultConfigDir } from "./config/configDir.js";
import { classifyGateway, readProfileBaseUrl, type GatewayProvider } from "./gatewayProfile.js";
import { readUsageKeys, type UsageKeyEntry } from "./usageKeys.js";

export const OPENCODE_GO_USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
// Kimi marks this endpoint experimental: its parser accepts one shape and calls
// anything else unknown.
export const KIMI_USAGE_URL = "https://api.kimi.com/coding/v1/usages";

/** The reason a gateway profile with no key set is unknown. */
export const NO_USAGE_KEY_REASON = "no usage key set";

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

export interface GatewayWindow {
  percent: number;
  resets_at?: number; // epoch ms
}

/** One profile's last reading as the daemon keeps it. `reason` set means unknown: no window is kept beside it. */
export interface GatewayReading {
  /** null: the profile's endpoint is not a gateway this reader knows. */
  provider: GatewayProvider | null;
  fetched_at: number;
  session?: GatewayWindow;
  weekly?: GatewayWindow;
  monthly?: GatewayWindow;
  /** Limits whose span the gateway did not state, so no named slot can hold them. */
  quota?: GatewayWindow[];
  reason?: string;
}

export interface GatewayCache {
  profiles: Record<string, GatewayReading>;
}

type Slots = { session?: GatewayWindow; weekly?: GatewayWindow; monthly?: GatewayWindow };
export type ParsedGateway = { ok: true; windows: Slots; quota?: GatewayWindow[] } | { ok: false; reason: string };

// ---- parsers ---------------------------------------------------------------

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const round2 = (n: number) => Math.round(n * 100) / 100;

function isoMs(v: unknown): number | null {
  if (typeof v !== "string" || !v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** OpenCode Go: `usage.{rolling,weekly,monthly}`, each `{percent 0-100, resetsAt ISO}`. rolling is the 5 hour session window. */
export function parseOpenCodeGoUsage(body: unknown): ParsedGateway {
  const usage = isObject(body) ? body.usage : undefined;
  if (!isObject(usage)) return { ok: false, reason: "unexpected response: no usage object" };
  const windows: Slots = {};
  for (const [key, slot] of [["rolling", "session"], ["weekly", "weekly"], ["monthly", "monthly"]] as const) {
    const m = usage[key];
    if (m === undefined) continue;
    if (!isObject(m) || typeof m.percent !== "number" || !Number.isFinite(m.percent) || m.percent < 0 || m.percent > 100) {
      return { ok: false, reason: `unexpected response: bad ${key} meter` };
    }
    let resets_at: number | undefined;
    if (m.resetsAt !== undefined) {
      const t = isoMs(m.resetsAt);
      if (t === null) return { ok: false, reason: `unexpected response: bad ${key} reset time` };
      resets_at = t;
    }
    windows[slot] = { percent: round2(m.percent), ...(resets_at !== undefined ? { resets_at } : {}) };
  }
  if (!Object.keys(windows).length) return { ok: false, reason: "unexpected response: no meters" };
  return { ok: true, windows };
}

const UNIT_MINUTES: Record<string, number> = { TIME_UNIT_MINUTE: 1, TIME_UNIT_HOUR: 60, TIME_UNIT_DAY: 24 * 60 };

function numeric(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v);
  return null;
}

/** One Kimi `{limit, used | remaining, resetTime}` block to a window. */
function kimiDetail(d: unknown): GatewayWindow | null {
  if (!isObject(d)) return null;
  const limit = numeric(d.limit);
  if (limit === null || limit <= 0) return null;
  // proto3 JSON leaves a zero field out, so at most one of `used` and `remaining` can be missing.
  // A window with neither, or with one present but not a number, is not a shape we know: unknown.
  const present = (v: unknown) => v !== undefined;
  if (!present(d.used) && !present(d.remaining)) return null;
  const used = present(d.used) ? numeric(d.used) : null;
  const remaining = present(d.remaining) ? numeric(d.remaining) : null;
  if ((present(d.used) && used === null) || (present(d.remaining) && remaining === null)) return null;
  const spent = used !== null ? used : remaining !== null ? limit - remaining : null;
  if (spent === null || spent < 0 || spent > limit) return null;
  const t = isoMs(d.resetTime);
  if (t === null) return null;
  return { percent: round2((spent * 100) / limit), resets_at: t };
}

const SESSION_MIN = 300;
const WEEK_MIN = 7 * 24 * 60;

/**
 * Kimi Code `/coding/v1/usages` (experimental), as observed:
 * `{ usage?: {limit, remaining|used, resetTime}, limits: [{ window: {duration, timeUnit}, detail: {...} }] }`.
 * A limit is named session / weekly / monthly only by its stated window length
 * (300 minutes, 7 days, 28 to 31 days). A limit of another length, and the
 * top-level `usage` summary, state no span we can trust, so they are listed as
 * a quota and never put in a named slot. Any entry that does not fit makes the
 * whole reading unknown.
 */
export function parseKimiUsages(body: unknown): ParsedGateway {
  if (!isObject(body)) return { ok: false, reason: "unexpected response: not an object" };
  const windows: Slots = {};
  const quota: GatewayWindow[] = [];
  if (body.usage !== undefined) {
    const w = kimiDetail(body.usage);
    if (!w) return { ok: false, reason: "unexpected response: bad usage summary" };
    quota.push(w);
  }
  if (body.limits !== undefined) {
    if (!Array.isArray(body.limits)) return { ok: false, reason: "unexpected response: limits is not a list" };
    for (const entry of body.limits) {
      const win = isObject(entry) && isObject(entry.window) ? entry.window : null;
      const w = isObject(entry) ? kimiDetail(entry.detail) : null;
      const unit = win && typeof win.timeUnit === "string" ? UNIT_MINUTES[win.timeUnit] : undefined;
      const duration = win ? numeric(win.duration) : null;
      if (!win || !w || unit === undefined || duration === null || duration <= 0) {
        return { ok: false, reason: "unexpected response: bad limit entry" };
      }
      const minutes = duration * unit;
      const slot: keyof Slots | null =
        Math.abs(minutes - SESSION_MIN) <= 1 ? "session"
          : Math.abs(minutes - WEEK_MIN) <= 1 ? "weekly"
            : minutes >= 28 * 24 * 60 && minutes <= 31 * 24 * 60 ? "monthly"
              : null;
      if (!slot) quota.push(w);
      // Two limits claiming one slot: the fuller one binds.
      else if (!windows[slot] || windows[slot]!.percent < w.percent) windows[slot] = w;
    }
  }
  if (!Object.keys(windows).length && !quota.length) return { ok: false, reason: "unexpected response: no limits" };
  return { ok: true, windows, quota };
}

// ---- the one request -------------------------------------------------------

export type GatewayFetch = { ok: true; json: unknown } | { ok: false; reason: string };

/** The body of an answer as JSON, read while it streams: past `maxBytes` the read stops and the answer is "too large". */
export async function readJsonCapped(res: Response, maxBytes: number): Promise<GatewayFetch> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, reason: "response too large" };
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false, reason: "response too large" };
    }
    chunks.push(value);
  }
  try {
    return { ok: true, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { ok: false, reason: "response is not JSON" };
  }
}

/**
 * GET `url` with the key as a Bearer token. Bounded in time and size, and a
 * redirect is a failure (a followed one would carry the key to another host).
 * Every failure is a fixed phrase: no error message, URL or header is passed on.
 */
export async function fetchGatewayJson(
  url: string,
  token: string,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number } = {},
): Promise<GatewayFetch> {
  const maxBytes = opts.maxBytes ?? MAX_RESPONSE_BYTES;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, opts.timeoutMs ?? REQUEST_TIMEOUT_MS);
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      redirect: "manual",
      signal: controller.signal,
    });
    if (res.status >= 300 && res.status < 400) return { ok: false, reason: "unexpected redirect" };
    if (res.status === 401 || res.status === 403) return { ok: false, reason: `the gateway refused the key (HTTP ${res.status})` };
    if (res.status === 429) return { ok: false, reason: "rate limited (HTTP 429)" };
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
    return await readJsonCapped(res, maxBytes);
  } catch {
    return { ok: false, reason: timedOut ? "timed out" : "network error" };
  } finally {
    clearTimeout(timer);
  }
}

// ---- the cache `cast usage` reads ------------------------------------------

function cachePath(): string {
  return path.join(defaultConfigDir(), "gateway-usage.json");
}

export function readGatewayCache(): GatewayCache {
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath(), "utf8"));
    if (isObject(parsed) && isObject(parsed.profiles)) return { profiles: parsed.profiles as Record<string, GatewayReading> };
  } catch {}
  return { profiles: {} };
}

// ---- the poll --------------------------------------------------------------

async function readOne(
  dir: string,
  key: UsageKeyEntry | undefined,
  now: number,
  fetchImpl: typeof fetch | undefined,
): Promise<GatewayReading> {
  // A key's own provider is the person's word; without one, the profile's endpoint says.
  const provider = key?.provider ?? classifyGateway(readProfileBaseUrl(dir));
  if (!provider) return { provider: null, fetched_at: now, reason: "no usage reader for this profile's endpoint" };
  if (!key) return { provider, fetched_at: now, reason: NO_USAGE_KEY_REASON };
  const url = provider === "opencode-go" ? OPENCODE_GO_USAGE_URL : KIMI_USAGE_URL;
  const res = await fetchGatewayJson(url, key.key, { fetchImpl });
  if (!res.ok) return { provider, fetched_at: now, reason: res.reason };
  const parsed = provider === "opencode-go" ? parseOpenCodeGoUsage(res.json) : parseKimiUsages(res.json);
  if (!parsed.ok) return { provider, fetched_at: now, reason: parsed.reason };
  return { provider, fetched_at: now, ...parsed.windows, ...(parsed.quota?.length ? { quota: parsed.quota } : {}) };
}

/** Read every provider profile once and write what came back. Returns the readings by profile id. Never throws. */
export async function pollGatewayUsage(
  opts: { now?: number; fetchImpl?: typeof fetch; profiles?: { profile: { id: string }; dir: string }[] } = {},
): Promise<Record<string, GatewayReading>> {
  const now = opts.now ?? Date.now();
  const out: Record<string, GatewayReading> = {};
  try {
    const profiles = opts.profiles ?? (await collectClaudeProviderProfileDirs());
    const keys = readUsageKeys();
    await Promise.all(profiles.map(async ({ profile, dir }) => {
      out[profile.id] = await readOne(dir, keys[profile.id], now, opts.fetchImpl);
    }));
    if (Object.keys(out).length || fs.existsSync(cachePath())) {
      atomicWriteFile(cachePath(), JSON.stringify({ version: 1, profiles: out }, null, 2), { mode: 0o644 });
    }
  } catch {
    // An unreadable profile dir or an unwritable cache leaves the last file in place; the rows then age into "stale".
  }
  return out;
}

let inFlight = false;

/**
 * The daemon's tick (the Claude and Codex usage cadence), for the gateways and
 * the registered usage sources. Skips a remote device, which never reads usage,
 * and a tick while one is running. `opts` is the test seam: the profiles, the
 * fetch, the clock and whether this is remote.
 */
export async function maintainGatewayUsage(opts: Parameters<typeof pollGatewayUsage>[0] & { remote?: boolean } = {}): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    const remote = opts.remote ?? (await import("./remote/device.js")).isRemoteDevice();
    if (!remote) {
      await pollGatewayUsage(opts);
      // The usage sources the person registered (usageSources.ts) ride the same tick.
      await (await import("./externalUsage.js")).pollExternalUsage({ now: opts.now, fetchImpl: opts.fetchImpl });
    }
  } finally {
    inFlight = false;
  }
}
