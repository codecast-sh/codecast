// The daemon's reader for the usage sources a person registered (usageSources.ts).
// Runs on this machine on the same tick as the built-in readers
// (maintainGatewayUsage), and:
//
// - sends the source's key, when it has one, as a Bearer header to the one URL
//   the person registered, never to another origin: a redirect to the same origin
//   is followed (three hops at most), any other is a failure. The key never
//   reaches a log, an error, a reason, the cache or the codecast backend, which
//   neither sees it nor fetches these URLs.
// - bounds the answer: ten seconds, 64 KB read while it streams, at most 20
//   accounts with 3 windows each. A refused URL, a failure, a timeout, a body
//   that is too large, not JSON or not exactly the version 1 shape is recorded
//   as unknown with a fixed reason. It is never turned into 0% or 100%.
// - keeps percents, reset times and the labels the source gave in
//   ~/.codecast/external-usage.json (0600); `cast usage` reads that file and
//   never touches a source itself.
//
// The answer, `{ "version": 1, "accounts": [{ "id", "label", "windows": [{ "kind", "percent", "resets_at" }] }] }`:
// `kind` is "session", "weekly" or "monthly" (once each per account), `percent`
// a number from 0 to 100, `resets_at` an ISO 8601 time with its offset (or left
// out). Any other field, anywhere, makes the reading unknown. An account with a
// window whose reset is not after the moment of the read is a source serving an
// old answer: that account is kept as stale and shows as unknown.

import * as fs from "fs";
import * as path from "path";
import { atomicWriteFile } from "./atomicWrite.js";
import { defaultConfigDir } from "./config/configDir.js";
import { readJsonCapped, type GatewayWindow } from "./gatewayUsage.js";
import { readUsageSources, type LoadedUsageSource } from "./usageSources.js";
import { sourceUse } from "./usageSourceUse.js";
import { checkUsageSourceUrl } from "./usageSourceUrl.js";

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_REDIRECTS = 3;
export const MAX_ACCOUNTS = 20;
export const MAX_LABEL_LENGTH = 80;
export const MAX_ID_LENGTH = 64;
const RESET_FUTURE_MS = 400 * 24 * 60 * 60 * 1000;

export interface ExternalAccount {
  id: string;
  label: string;
  /**
   * One of its windows had already reset when the source was read, so the source
   * is serving an old answer (a cache of its own). No window is kept: the
   * percent was for a period that is over, and nothing here may read it as 0%.
   */
  stale?: true;
  session?: GatewayWindow;
  weekly?: GatewayWindow;
  monthly?: GatewayWindow;
}

/** One source's last reading. `reason` set means unknown: no account is kept beside it. */
export interface ExternalReading {
  fetched_at: number;
  accounts?: ExternalAccount[];
  reason?: string;
}

export interface ExternalCache {
  sources: Record<string, ExternalReading>;
}

export type ParsedSource = { ok: true; accounts: ExternalAccount[] } | { ok: false; reason: string };

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const round2 = (n: number) => Math.round(n * 100) / 100;
const KINDS = ["session", "weekly", "monthly"] as const;
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
// Controls (an escape sequence in a label would reach the terminal), every invisible format character (zero-width, directional and tag
// characters, U+FEFF, U+2060) and the line and paragraph separators, by Unicode category so none has to be listed.
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

const bad = (what: string): ParsedSource => ({ ok: false, reason: `unexpected response: ${what}` });
const onlyKeys = (o: Record<string, unknown>, allowed: readonly string[]) => Object.keys(o).every((k) => allowed.includes(k));

/** Strict `version: 1` validation. Every refusal is a fixed phrase naming a position, never a value from the body. */
export function parseUsageSourceResponse(body: unknown, now: number): ParsedSource {
  if (!isObject(body)) return bad("not an object");
  if (!onlyKeys(body, ["version", "accounts"])) return bad("unknown field at the top level");
  if (body.version !== 1) return bad("version is not 1");
  if (!Array.isArray(body.accounts)) return bad("accounts is not a list");
  if (!body.accounts.length) return bad("no accounts");
  if (body.accounts.length > MAX_ACCOUNTS) return bad(`more than ${MAX_ACCOUNTS} accounts`);
  const accounts: ExternalAccount[] = [];
  const ids = new Set<string>();
  for (const [i, a] of body.accounts.entries()) {
    const at = `accounts[${i}]`;
    if (!isObject(a)) return bad(`${at} is not an object`);
    if (!onlyKeys(a, ["id", "label", "windows"])) return bad(`${at} has an unknown field`);
    if (typeof a.id !== "string" || !a.id || a.id.length > MAX_ID_LENGTH || !/^[A-Za-z0-9._:@+-]+$/.test(a.id)) return bad(`${at} has a bad id`);
    if (ids.has(a.id)) return bad(`${at} repeats an id`);
    ids.add(a.id);
    if (typeof a.label !== "string" || !a.label.trim() || a.label.length > MAX_LABEL_LENGTH || UNSAFE_TEXT.test(a.label)) return bad(`${at} has a bad label`);
    if (!Array.isArray(a.windows) || !a.windows.length || a.windows.length > KINDS.length) return bad(`${at} has a bad windows list`);
    const account: ExternalAccount = { id: a.id, label: a.label.trim() };
    let staleWindow = false;
    for (const [j, w] of a.windows.entries()) {
      const wat = `${at}.windows[${j}]`;
      if (!isObject(w)) return bad(`${wat} is not an object`);
      if (!onlyKeys(w, ["kind", "percent", "resets_at"])) return bad(`${wat} has an unknown field`);
      const kind = KINDS.find((k) => k === w.kind);
      if (!kind) return bad(`${wat} has a bad kind`);
      if (account[kind]) return bad(`${wat} repeats a kind`);
      if (typeof w.percent !== "number" || !Number.isFinite(w.percent) || w.percent < 0 || w.percent > 100) return bad(`${wat} has a bad percent`);
      let resets_at: number | undefined;
      if (w.resets_at !== undefined && w.resets_at !== null) {
        const t = typeof w.resets_at === "string" && ISO_WITH_OFFSET.test(w.resets_at) ? Date.parse(w.resets_at) : NaN;
        if (!Number.isFinite(t) || t > now + RESET_FUTURE_MS) return bad(`${wat} has a bad resets_at`);
        resets_at = t;
      }
      // A window that was over when it was read describes no period we can measure.
      if (resets_at !== undefined && resets_at <= now) staleWindow = true;
      account[kind] = { percent: round2(w.percent), ...(resets_at !== undefined ? { resets_at } : {}) };
    }
    accounts.push(staleWindow ? { id: account.id, label: account.label, stale: true } : account);
  }
  return { ok: true, accounts };
}

// ---- the one request -------------------------------------------------------

export type SourceFetch = { ok: true; json: unknown } | { ok: false; reason: string };

/**
 * GET a source's URL, with its key as a Bearer token when it has one. A
 * redirect is followed only within the same origin, the key goes nowhere else
 * (and never through a proxy to an http loopback host),
 * and the URL is checked again at each hop. Every failure is a fixed phrase:
 * no error message, URL or header is passed on.
 */
export async function fetchSourceJson(
  url: string,
  key: string | undefined,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number } = {},
): Promise<SourceFetch> {
  const first = checkUsageSourceUrl(url);
  if (!first.ok) return { ok: false, reason: first.reason };
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, opts.timeoutMs ?? REQUEST_TIMEOUT_MS);
  try {
    let target = first.url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await (opts.fetchImpl ?? fetch)(target.href, {
        method: "GET",
        headers: { Accept: "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        redirect: "manual",
        signal: controller.signal,
        // The policy lets only a loopback host use http, and a key in clear text for it must not leave
        // the machine: HTTP_PROXY would otherwise carry the request, key and all, to the proxy. https keeps
        // the proxy settings, since a tunnel through a proxy still ends at the host the person named.
        ...(target.protocol === "http:" ? { proxy: false } : {}),
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        const location = res.headers.get("location");
        let next: URL | null = null;
        try { next = location ? new URL(location, target) : null; } catch {}
        const checked = next ? checkUsageSourceUrl(next.href) : null;
        if (!checked?.ok) return { ok: false, reason: "unexpected redirect" };
        if (checked.url.origin !== target.origin) return { ok: false, reason: "redirected to another origin, not followed" };
        target = checked.url;
        continue;
      }
      if (res.status === 401 || res.status === 403) return { ok: false, reason: key ? `the source refused the key (HTTP ${res.status})` : `the source wants a key (HTTP ${res.status}): set one with cast usage source add --key` };
      if (res.status === 429) return { ok: false, reason: "rate limited (HTTP 429)" };
      if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
      return await readJsonCapped(res, opts.maxBytes ?? MAX_RESPONSE_BYTES);
    }
    return { ok: false, reason: "too many redirects" };
  } catch {
    return { ok: false, reason: timedOut ? "timed out" : "network error" };
  } finally {
    clearTimeout(timer);
  }
}

// ---- the cache `cast usage` reads ------------------------------------------

function cachePath(): string {
  return path.join(defaultConfigDir(), "external-usage.json");
}

export function readExternalCache(): ExternalCache {
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath(), "utf8"));
    if (isObject(parsed) && parsed.version === 1 && isObject(parsed.sources)) return { sources: parsed.sources as Record<string, ExternalReading> };
  } catch {}
  return { sources: {} };
}

// ---- the poll --------------------------------------------------------------

async function readOne(s: LoadedUsageSource, now: number, fetchImpl: typeof fetch | undefined): Promise<ExternalReading> {
  const res = await fetchSourceJson(s.url, s.key, { fetchImpl });
  if (!res.ok) return { fetched_at: now, reason: res.reason };
  const parsed = parseUsageSourceResponse(res.json, now);
  return parsed.ok ? { fetched_at: now, accounts: parsed.accounts } : { fetched_at: now, reason: parsed.reason };
}

/**
 * Read every registered source that is in use once and write what came back.
 * A source that is set aside is not asked and holds no reading (the rows say why,
 * from its setup): its profile has a usage key of its own, its profile or agent
 * is gone, another source reads that profile, or the entry is unusable. Returns
 * the readings by source name. Never throws. `profileIds` and `keyedProfiles`
 * are the test seam for the profiles on this machine and the ones with a usage key.
 */
export async function pollExternalUsage(
  opts: { now?: number; fetchImpl?: typeof fetch; profileIds?: ReadonlySet<string>; keyedProfiles?: ReadonlySet<string> } = {},
): Promise<Record<string, ExternalReading>> {
  const now = opts.now ?? Date.now();
  const out: Record<string, ExternalReading> = {};
  try {
    const { sources } = readUsageSources();
    const needsProfiles = sources.some((s) => s.maps_to.kind === "profile");
    const profileIds = opts.profileIds ?? (needsProfiles ? new Set((await (await import("./claudeProfileInventory.js")).collectClaudeProviderProfileDirs()).map((p) => p.profile.id)) : new Set<string>());
    const keyedProfiles = opts.keyedProfiles ?? (needsProfiles ? new Set((await import("./usageKeys.js")).listUsageKeys().map((k) => k.profile)) : new Set<string>());
    const use = sourceUse(sources, profileIds, keyedProfiles);
    await Promise.all(sources.filter((s) => !use.get(s.name)).map(async (s) => {
      out[s.name] = await readOne(s, now, opts.fetchImpl);
    }));
    if (Object.keys(out).length || fs.existsSync(cachePath())) {
      atomicWriteFile(cachePath(), JSON.stringify({ version: 1, sources: out }, null, 2), { mode: 0o600 });
    }
  } catch {
    // An unwritable cache leaves the last file in place; the rows then age into "stale".
  }
  return out;
}
