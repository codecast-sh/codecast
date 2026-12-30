// A monthly spend cap is not on any usage meter, and a weekly limit can park
// sessions while the stored meter still reads under 100. The provider names
// both in the banner. The readers of a profile's meter mark that account
// blocked until the reset the banner prints.
import type { Id, Doc } from "../_generated/dataModel";
import { isBannerTurn, parkWalk } from "../inboxFilters";
import { runsOnClaudeProfile } from "../sessionLaunch";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function zonedWallToUtc(y: number, mo: number, d: number, h: number, mi: number, timeZone: string): number | undefined {
  const guess = Date.UTC(y, mo, d, h, mi);
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(new Date(guess));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? "0");
    return guess - (Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute")) - guess);
  } catch {
    return undefined;
  }
}

/** A spend-limit banner ("You've hit your org's monthly spend limit · … ·
 *  your weekly limit resets Nov 19, 5am (UTC)") names the week whose reset
 *  puts the account back on its plan, which is what lifts the block. That
 *  instant also identifies the account (withSpendCap matches it to the
 *  nearest weekly reset), and the account a host claims to run can differ from the token the process
 *  holds (an inherited CLAUDE_CODE_OAUTH_TOKEN, 2026-11-12). Undefined for any
 *  other banner. */
export function spendCapUntil(content: string | null | undefined, bannerTs: number): number | undefined {
  if (!content || !/spend limit/i.test(content)) return undefined;
  return datedReset(content, bannerTs);
}

/** The dated reset a banner prints: "resets Nov 19, 7pm (UTC)", "resets Dec 28 at 10am (UTC)", and with the year
 *  once that is not the current one: "resets Jan 6, 2027 at 5am (UTC)". */
function datedReset(content: string, bannerTs: number): number | undefined {
  const m = content.match(/resets\s+([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?,?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i);
  if (!m) return undefined;
  const month = MONTHS.indexOf(m[1].toLowerCase());
  if (month < 0) return undefined;
  const hour = (Number(m[4]) % 12) + (m[6].toLowerCase() === "pm" ? 12 : 0);
  const at = (y: number) => zonedWallToUtc(y, month, Number(m[2]), hour, Number(m[5] ?? "0"), m[7]);
  if (m[3]) return at(Number(m[3]));
  const year = new Date(bannerTs).getUTCFullYear();
  const t = at(year);
  return t !== undefined && t < bannerTs - 24 * 3600_000 ? at(year + 1) : t;
}

/** A weekly-limit banner ("You've hit your weekly limit · resets Nov 19, 7pm
 *  (UTC)") names the week that is already spent. The same reset identifies
 *  the account, the way a spend banner does. A Fable banner, a 5-hour banner
 *  and a weekly line with no date do not: those resets do not name one
 *  account's week. Undefined for anything else, including a spend banner. */
export function weeklyLimitUntil(content: string | null | undefined, bannerTs: number): number | undefined {
  if (!content || !/you['’]ve hit your weekly limit\b/i.test(content)) return undefined;
  return datedReset(content, bannerTs);
}

const SESSION_WINDOW_MS = 5 * 3600_000;
/** A banner prints its 5 hour reset to the minute, and a meter can round it differently. */
export const SESSION_RESET_MATCH_MS = 10 * 60_000;

/** The reset a 5 hour limit banner prints ("resets 6:10pm (UTC)"), which has
 *  a time and no date: the next such time after the banner. Undefined for any
 *  other banner, or for a reset no 5 hour window could have. */
export function sessionLimitUntil(content: string | null | undefined, bannerTs: number): number | undefined {
  if (!content || !/you['’]ve hit your (?:5-hour|session) limit\b/i.test(content)) return undefined;
  const m = content.match(/resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i);
  if (!m) return undefined;
  if (Number(m[1]) < 1 || Number(m[1]) > 12 || Number(m[2] ?? "0") > 59) return undefined;
  const hour = (Number(m[1]) % 12) + (m[3].toLowerCase() === "pm" ? 12 : 0);
  // The zone's own date can be a day either side of the UTC one.
  const day = new Date(bannerTs);
  for (const shift of [-1, 0, 1]) {
    const t = zonedWallToUtc(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + shift, hour, Number(m[2] ?? "0"), m[4]);
    if (t !== undefined && t > bannerTs && t - bannerTs <= SESSION_WINDOW_MS + SESSION_RESET_MATCH_MS) return t;
  }
  return undefined;
}

// A banner's printed reset can sit this far from the meter's resets_at and still name that account.
const SPEND_CAP_MATCH_MS = 90 * 60_000;

/** The reset a limit banner turn prints, if it names one account's week. */
export function bannerReset(turn: { role: string; content?: string | null; timestamp?: number }): number | undefined {
  if (!isBannerTurn(turn) || typeof turn.timestamp !== "number") return undefined;
  return spendCapUntil(turn.content, turn.timestamp) ?? weeklyLimitUntil(turn.content, turn.timestamp);
}

type StoredLimits = Pick<Doc<"conversations">, "limit_resets" | "session_limit">;

/** What the park's banners say after a write of `rows` (limit_resets and
 *  session_limit), or null when it does not change. A park that is lifted
 *  clears both; a fresh park (or one a real turn in this write re-opened)
 *  starts them empty; a park stamped before limit_resets existed stays without
 *  it, so spendCapsOf keeps scanning that tail. Only banners after the last
 *  real turn count: the earlier ones are superseded with the park they
 *  belonged to. Past resets are dropped from the list. */
export function limitResetsPatch(
  conv: { pending_api_error?: boolean } & StoredLimits,
  rows: readonly { role: string; content?: string | null; timestamp?: number }[],
  opts: { pending: boolean; liftedAt: number; now: number },
): StoredLimits | null {
  let next: number[] | undefined;
  let session: StoredLimits["session_limit"];
  if (opts.pending) {
    const fresh = conv.pending_api_error !== true || opts.liftedAt > 0;
    const base = fresh ? [] : conv.limit_resets;
    next = base?.filter((t) => t > opts.now);
    session = fresh ? undefined : conv.session_limit;
    for (const row of rows) {
      const at = row.timestamp ?? 0;
      if (at <= opts.liftedAt) continue;
      const until = bannerReset(row);
      if (next && until !== undefined && until > opts.now && !next.includes(until)) next.push(until);
      const window = isBannerTurn(row) ? sessionLimitUntil(row.content, at) : undefined;
      if (window !== undefined && at > (session?.at ?? 0)) session = { until: window, at };
    }
  }
  const prev = conv.limit_resets;
  const same = prev === next || (!!prev && !!next && prev.length === next.length && prev.every((t, i) => t === next![i]));
  const sameSession = conv.session_limit?.at === session?.at && conv.session_limit?.until === session?.until;
  if (same && sameSession) return null;
  return { ...(same ? {} : { limit_resets: next }), ...(sameSession ? {} : { session_limit: session }) };
}

/** Every future reset the user's limit-parked conversations print. Reads the
 *  stored limit_resets (limitResetsPatch); it scans a park's transcript tail
 *  only for a park stamped before that field existed. listAccountProfiles is
 *  a live query, and scanning every park's last 20 messages made each run
 *  read ~1,000 documents and 9 MB, re-run on every message in those
 *  conversations (2026-12-13, the top read cost on prod). */
export async function spendCapsOf(ctx: { db: any }, userId: Id<"users">, now: number): Promise<number[]> {
  const parked: Doc<"conversations">[] = await ctx.db
    .query("conversations")
    .withIndex("by_user_pending_api_error", (q: any) => q.eq("user_id", userId).eq("pending_api_error", true))
    .order("desc")
    .take(50);
  const caps: number[] = [];
  const keep = (until: number | undefined) => {
    if (until !== undefined && until > now && !caps.includes(until)) caps.push(until);
  };
  for (const conv of parked) {
    // A provider profile's reset is its provider's, not a Claude account's.
    if (conv.pending_api_error_kind !== "limit" || runsOnClaudeProfile(conv)) continue;
    if (Array.isArray(conv.limit_resets)) {
      for (const until of conv.limit_resets) keep(until);
      continue;
    }
    for (const until of await tailResets(ctx, conv._id, now)) keep(until);
  }
  return caps;
}

/** The resets the banners of a conversation's own park print: the stored list, else its transcript's tail. A park the
 *  server puts back itself (accountSwitch restamps) stores none, and one stored before the server could read its date
 *  has an empty list, so a session out of usage for a week read as one at a
 *  short limit and kept a stopped change nobody could ship (ct-119501, 2026-12-30). Unlike the caps above, which hold
 *  for the account, a banner from before the session's last real turn says nothing about it now. */
export const parkResets = async (ctx: { db: any }, conv: Pick<Doc<"conversations">, "_id" | "limit_resets">, now: number): Promise<number[]> =>
  conv.limit_resets?.length ? conv.limit_resets : tailResets(ctx, conv._id, now, { thisPark: true });

/** The future resets a park's transcript tail prints. The newest banner is
 *  often the account the fleet just left for; the weekly block that caused
 *  the hop is a few turns earlier and still names a reset in the future, so
 *  every such reset in the tail counts. */
export async function tailResets(ctx: { db: any }, conversationId: Id<"conversations">, now: number, opts: { thisPark?: boolean } = {}): Promise<number[]> {
  const tail: Doc<"messages">[] = await ctx.db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conversationId))
    .order("desc")
    .take(20);
  const liftedAt = opts.thisPark ? parkWalk([...tail].reverse()).liftedAt : 0;
  const out: number[] = [];
  for (const turn of tail) {
    if (liftedAt && turn.timestamp <= liftedAt) continue;
    const until = bannerReset(turn);
    if (until !== undefined && until > now && !out.includes(until)) out.push(until);
  }
  return out;
}

/** The accounts whose week resets nearest to a banner's reset, within SPEND_CAP_MATCH_MS. */
function nearestWeeks<P extends { usage?: any }>(profiles: readonly P[], cap: number): P[] {
  const near = profiles
    .map((p) => ({ p, d: Math.abs(cap - (p.usage?.weekly?.resets_at ?? Infinity)) }))
    .filter((x) => x.d <= SPEND_CAP_MATCH_MS);
  const best = Math.min(...near.map((x) => x.d));
  return near.filter((x) => x.d === best).map((x) => x.p);
}

/** Whether a park's banners name other accounts than the one its machine is on. A running session keeps the account
 *  it started with after its machine moves, and its row can already name the new one: on 2026-12-30 a session refused
 *  on a spent account sent its Mac off the account it had just moved to, at 2% of its week. Only a reset that is
 *  another account's proves it. A week does so only while the machine's account shows its own. A 5 hour window is
 *  judged by `sessionAccount`, the account its message was found to be about (limitMarks.ts); one found to be about
 *  none proves nothing. Every limit of the park has to name another account: an older one of an account the session
 *  left can stand beside a refusal on this one. */
export function refusedElsewhere(
  conv: StoredLimits,
  activeEmail: string | undefined,
  profiles: readonly { email?: string; usage?: any }[],
  sessionAccount: string | undefined,
): boolean {
  const resets = conv.limit_resets ?? [];
  if (!activeEmail || (!resets.length && !conv.session_limit)) return false;
  if (conv.session_limit && (!sessionAccount || sessionAccount === activeEmail.trim().toLowerCase())) return false;
  if (resets.length && !profiles.some((p) => p.email === activeEmail && p.usage?.weekly?.resets_at)) return false;
  return resets.every((cap) => {
    const named = nearestWeeks(profiles, cap);
    return named.length > 0 && named.every((p) => p.email !== activeEmail);
  });
}

/** Each banner's reset blocks the one account whose week resets nearest to
 *  it, within SPEND_CAP_MATCH_MS. Several accounts can reset close together
 *  (mike and claude3 both at 09:00, claude2 at 10:00), so a looser match would
 *  block every one of them for one account's banner. When two accounts tie
 *  for nearest, the banner cannot say which it was and blocks neither: a
 *  wrong block takes a working account out of the pool, while a missed one
 *  only lets a session park again. */
export function withSpendCap<P extends { usage?: any }>(profiles: P[], caps: number[]): P[] {
  if (!caps.length) return profiles;
  const blocked = new Map<P, number>();
  for (const cap of caps) {
    const nearest = nearestWeeks(profiles, cap);
    if (nearest.length === 1) blocked.set(nearest[0], Math.max(cap, blocked.get(nearest[0]) ?? 0));
  }
  return profiles.map((p) => {
    const until = blocked.get(p);
    return until === undefined ? p : { ...p, usage: { ...p.usage, blocked_until: until } };
  });
}
