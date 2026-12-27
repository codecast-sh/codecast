// Reads an account's usage windows with its setup token alone: a model request
// answers with the windows in its headers, where the usage endpoint needs the
// saved login.
import { CcAccountError, type CcUsageSnapshot, type CcUsageWindow } from "./ccAccounts.js";
import { parseRateLimitFingerprint, parseScopedRateLimitWindow, type RateLimitFingerprint } from "./ccRateLimitHeaders.js";

const CC_MESSAGES_URL = process.env.CODECAST_CC_MESSAGES_URL || "https://api.anthropic.com/v1/messages";
// Haiku 4.5, not 5.5: on a subscription token claude-haiku-5-5 answers a bare
// call 429 with no window headers (three accounts, 2026-10-07).
const CC_PROBE_MODEL = process.env.CODECAST_CC_PROBE_MODEL || "claude-haiku-4-5-20251001";

/** One-token model call whose only purpose is the rate-limit headers. Costs a
 *  handful of input tokens on the account; never touches the credential store. */
async function probeModel(
  bearerToken: string,
  model: string,
  fetchImpl: typeof fetch = fetch,
  system?: string,
): Promise<{ status: number; fp: RateLimitFingerprint; scoped: CcUsageWindow | null; windowed: boolean; body: () => Promise<string> }> {
  const res = await fetchImpl(CC_MESSAGES_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearerToken}`,
      "anthropic-beta": "oauth-2025-04-20",
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      "user-agent": "codecast-account-probe",
    },
    body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "hi" }], ...(system && { system }) }),
    signal: AbortSignal.timeout(20000),
  });
  const fp = parseRateLimitFingerprint(res.headers);
  // A refusal for a spent window names the windows it was judged on. One that
  // names none was refused for another reason and says nothing about them.
  const windowed = fp.five_hour_reset != null || fp.seven_day_reset != null || !!res.headers.get("anthropic-ratelimit-unified-status");
  return { status: res.status, fp, scoped: parseScopedRateLimitWindow(res.headers), windowed, body: () => res.text().catch(() => "") };
}

export async function fetchRateLimitFingerprint(bearerToken: string, fetchImpl?: typeof fetch): Promise<RateLimitFingerprint> {
  const { status, fp, body } = await probeModel(bearerToken, CC_PROBE_MODEL, fetchImpl);
  // A limit-parked account answers 429 — with the same window headers, which
  // is all the fingerprint needs (2026-09-01: a mint for an exhausted account
  // was thrown away because the probe treated its 429 as a failure).
  // The 7d reset is the part an identity check needs; an account with no
  // 5-hour window never sends the 5h one.
  if ((status < 200 || status >= 300) && fp.seven_day_reset == null) {
    throw new CcAccountError(`Account probe failed: HTTP ${status} ${(await body()).slice(0, 160)}`);
  }
  return fp;
}

// The model whose own weekly window the usage endpoint reports as
// `weekly_scoped` (the /usage screen's third bar).
const CC_SCOPED_PROBE_MODEL = process.env.CODECAST_CC_SCOPED_PROBE_MODEL || "claude-fable-5-2";
// A subscription token reaches the scoped model only as Claude Code. Asked
// bare, the API answers an empty 429 whatever the window holds; with Claude
// Code's system line it answers with the model's own window headers. Without
// it six token accounts read no Fable meter while every one was at 100%, and
// auto-switch hopped a Fable session across all of them (2026-11-21).
export const CC_SCOPED_PROBE_SYSTEM = "You are Claude Code, Anthropic's official CLI for Claude.";

/**
 * A usage reading for an account whose saved login is dead but whose setup
 * token is live. The usage endpoint needs the login, so without this such an
 * account is read only by its own running sessions, whose statusLine carries
 * the two unified windows and never the model-scoped one: its Fable meter
 * froze at the last poll. On 2026-09-23 claude@ read Fable 55% from a poll 30
 * hours old while every Fable request on it was refused, and auto-switch kept
 * continuing sessions into it instead of moving them.
 *
 * The token can make model requests, and those answer the question directly.
 * One call on the probe model gives both unified windows from the headers. If
 * those windows admit requests, one call on the scoped model asks about its
 * window. An answer that carries the model's window is the reading itself. A
 * refusal that names rate-limit windows, with the unified ones open, can only
 * be the model's own window: it is spent. A success without the window means
 * it is not spent and its percent is unknowable, so an older reading below 100
 * is kept and a pegged one is dropped. When the unified windows refuse, the
 * scoped call proves nothing and the previous scoped reading stands.
 *
 * A refusal that names no window proves nothing either. The API answers a bare
 * request for the scoped model with an empty 429 whatever the window holds: on
 * 2026-11-17 six token accounts read "Fable 100%" with no reset time while one
 * of them ran Fable sessions at 31% of that window. Such a reading is dropped
 * unless it came with a reset time that has not passed.
 */
export async function fetchTokenUsageSnapshot(
  token: string,
  prev: CcUsageSnapshot | undefined,
  opts: { fetchImpl?: typeof fetch; now?: number } = {},
): Promise<CcUsageSnapshot> {
  const now = opts.now ?? Date.now();
  const fp = await fetchRateLimitFingerprint(token, opts.fetchImpl);
  const window = (util: number | null, reset: number | null): CcUsageWindow | undefined =>
    util == null ? undefined : { percent: Math.round(util * 100), ...(reset != null && { resets_at: reset * 1000 }) };
  const snap: CcUsageSnapshot = { fetched_at: now };
  const session = window(fp.five_hour_utilization, fp.five_hour_reset);
  const weekly = window(fp.seven_day_utilization, fp.seven_day_reset);
  if (session) snap.session = session;
  if (weekly) snap.weekly = weekly;
  const prevScoped = prev?.weekly_scoped;
  const unifiedOpen = (session?.percent ?? 0) < 100 && (weekly?.percent ?? 0) < 100;
  if (!unifiedOpen) {
    if (prevScoped) snap.weekly_scoped = prevScoped;
    return snap;
  }
  const scoped = await probeModel(token, CC_SCOPED_PROBE_MODEL, opts.fetchImpl, CC_SCOPED_PROBE_SYSTEM);
  const label = prevScoped?.label ?? "Fable";
  const liveReset = prevScoped?.resets_at && prevScoped.resets_at > now ? prevScoped.resets_at : undefined;
  if (scoped.scoped) {
    snap.weekly_scoped = { ...scoped.scoped, label };
  } else if (scoped.status === 429 && scoped.windowed) {
    snap.weekly_scoped = { percent: 100, ...(liveReset && { resets_at: liveReset }), label };
  } else if (scoped.status === 429) {
    if (prevScoped && (prevScoped.percent < 100 || liveReset)) snap.weekly_scoped = prevScoped;
  } else if (scoped.status >= 200 && scoped.status < 300) {
    if (prevScoped && prevScoped.percent < 100) snap.weekly_scoped = prevScoped;
  } else if (prevScoped) {
    snap.weekly_scoped = prevScoped;
  }
  return snap;
}
