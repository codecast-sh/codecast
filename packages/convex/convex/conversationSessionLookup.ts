type LookupRecord = any;
type LookupCtx = { db: any };

const hasMatchingUser = (
  record: LookupRecord | null,
  authUserId: { toString(): string } | string
): boolean => {
  if (!record?.user_id) return false;
  return record.user_id.toString() === authUserId.toString();
};

// One Claude session id can sit on several conversation rows: when a session
// moves to another person's machine, the transcript left on the old machine
// syncs into a new row under its original owner. Every caller filters by
// owner or access, so probe all of them; `.first()` returns whichever row
// the index holds first and hides the caller's own.
const sessionIdCandidatesNewestFirst = async (
  ctx: LookupCtx,
  sessionId: string
): Promise<LookupRecord[]> => {
  const candidates = await ctx.db
    .query("conversations")
    .withIndex("by_session_id", (q: any) => q.eq("session_id", sessionId))
    .take(16);
  return [...candidates].reverse();
};

export const findConversationBySessionReference = async (
  ctx: LookupCtx,
  sessionId: string,
  authUserId: { toString(): string } | string
): Promise<LookupRecord | null> => {
  const directConversation = (await sessionIdCandidatesNewestFirst(ctx, sessionId))
    .find((conversation) => hasMatchingUser(conversation, authUserId));
  if (directConversation) return directConversation;

  const managedSession = await ctx.db
    .query("managed_sessions")
    .withIndex("by_session_id", (query: any) => query.eq("session_id", sessionId))
    .first();

  if (!hasMatchingUser(managedSession, authUserId) || !managedSession?.conversation_id) {
    return null;
  }

  const linkedConversation = await ctx.db.get(managedSession.conversation_id);
  if (!hasMatchingUser(linkedConversation, authUserId)) {
    return null;
  }

  return linkedConversation;
};

// Resolve a conversation from whatever reference a human or agent actually has on
// hand: a `short_id` (the 7-char `jx…` token shown in the UI / feed), a Claude
// `session_id` (the JSONL UUID the daemon and `detectCurrentSessionId` know), or a
// raw conversation `_id`. The `accept` predicate decides which candidate to keep —
// short_id collides across users (it's only a 7-char prefix) and a session_id can
// resolve to someone else's row, so the traversal probes every shape and returns the
// first conversation `accept` approves. This is the single ref→conversation resolver;
// callers supply the access rule (own-only, or own-or-team for `cast send`).
// short_id is exactly the first 7 chars of the conversation id; accept a longer
// paste by truncating, so a full id pasted as a "short id" still matches. The
// index scan ascends by creation time; return newest first — short ids
// circulate for recent sessions, so when a short id collides the newest match
// is the one the caller almost certainly means.
//
// A longer ref that is a prefix of some candidates' ids keeps only those: it is
// how a caller picks one conversation out of a collision (`jx78gqj0` vs
// `jx78gqjj`), and truncating it back to the short id would hand them the
// newest match again. A longer ref that is a prefix of none still truncates.
const shortIdCandidatesNewestFirst = async (
  ctx: LookupCtx,
  ref: string
): Promise<LookupRecord[]> => {
  const candidates = await ctx.db
    .query("conversations")
    .withIndex("by_short_id", (q: any) => q.eq("short_id", ref.slice(0, 7)))
    .take(16);
  const newestFirst = [...candidates].reverse();
  if (ref.length > 7) {
    const narrowed = newestFirst.filter((c) => String(c._id).startsWith(ref));
    if (narrowed.length > 0) return narrowed;
  }
  return newestFirst;
};

// The other conversations a ref could have meant: when `ref` named `chosen`
// by a short id (or a prefix too short to single it out), the rest of the
// conversations that prefix matches, newest first. Empty for a full id or a
// session uuid. Callers filter by access before showing any of them.
export const otherShortIdMatches = async (
  ctx: LookupCtx,
  ref: string,
  chosen: LookupRecord
): Promise<LookupRecord[]> => {
  const trimmed = (ref ?? "").trim();
  if (trimmed.length < 7 || String(chosen._id) === trimmed) return [];
  const chosenShortId = chosen.short_id ?? String(chosen._id).slice(0, 7);
  if (chosenShortId !== trimmed.slice(0, 7)) return [];
  const candidates = await shortIdCandidatesNewestFirst(ctx, trimmed);
  return candidates.filter((c) => String(c._id) !== String(chosen._id));
};

// `rank` settles a short id that several accepted conversations share: the
// lowest rank wins, newest first among equals. Without it the newest accepted
// match wins, which shadows a long-lived session (a role's standing session, a
// lead running for weeks) behind any newer one that happens to share its prefix.
export const findConversationByAnyRefWhere = async (
  ctx: LookupCtx,
  ref: string,
  accept: (conversation: LookupRecord) => boolean | Promise<boolean>,
  rank?: (conversation: LookupRecord) => number | Promise<number>
): Promise<LookupRecord | null> => {
  const trimmed = (ref ?? "").trim();
  if (!trimmed) return null;

  // A full conversation id wins outright, BEFORE the short-id scan: short_id is
  // _id.slice(0, 7), so a full id's prefix can collide with some OTHER
  // conversation's short_id, and scanning short ids first would let a newer
  // accepted collision shadow the id's true target (same hazard
  // resolveConversationRefRanked documents). normalizeId also rejects ids from
  // other tables, which string refs would otherwise pass straight to db.get.
  // No fallback on an accept miss — re-resolving a full id as a prefix would
  // just recreate the collision. Fake test ctxs without normalizeId fall
  // through to the legacy last-resort db.get below.
  if (typeof ctx.db.normalizeId === "function") {
    const normalized = ctx.db.normalizeId("conversations", trimmed);
    if (normalized) {
      const byId = await ctx.db.get(normalized);
      return byId && (await accept(byId)) ? byId : null;
    }
  }

  let best: { candidate: LookupRecord; rank: number } | null = null;
  for (const candidate of await shortIdCandidatesNewestFirst(ctx, trimmed)) {
    if (!(await accept(candidate))) continue;
    if (!rank) return candidate;
    const r = await rank(candidate);
    if (!best || r < best.rank) best = { candidate, rank: r };
    if (r === 0) break;
  }
  if (best) return best.candidate;

  // session_id: directly on the conversation, or via the managed_sessions link.
  for (const candidate of await sessionIdCandidatesNewestFirst(ctx, trimmed)) {
    if (await accept(candidate)) return candidate;
  }

  const managedSession = await ctx.db
    .query("managed_sessions")
    .withIndex("by_session_id", (q: any) => q.eq("session_id", trimmed))
    .first();
  if (managedSession?.conversation_id) {
    const linked = await ctx.db.get(managedSession.conversation_id);
    if (linked && (await accept(linked))) return linked;
  }

  // Last resort for fake test ctxs only: the ref may be a full conversation
  // _id. On a real deployment normalizeId already owned this case above — an
  // unguarded db.get here would hand back docs from OTHER tables (normalizeId
  // returned null for the ref precisely because it isn't a conversations id).
  if (typeof ctx.db.normalizeId !== "function") {
    try {
      const byId = await ctx.db.get(trimmed as any);
      if (byId && (await accept(byId))) return byId;
    } catch {
      // not a valid id shape — fall through
    }
  }

  return null;
};

// The shortest prefix of `conversation`'s id that no other conversation's id
// starts with: its short id when nothing shares it, else one or more characters
// longer (jx7fw61j). A session names itself this way in the
// <session-message from> header, so a reply by that ref reaches it and not a
// session that shares its short id.
export const distinctShortRef = async (ctx: LookupCtx, conversation: LookupRecord): Promise<string> => {
  const id = String(conversation._id);
  const short = conversation.short_id ?? id.slice(0, 7);
  const others = (await ctx.db
    .query("conversations")
    .withIndex("by_short_id", (q: any) => q.eq("short_id", short))
    .take(16))
    .map((c: LookupRecord) => String(c._id))
    .filter((other: string) => other !== id && other.startsWith(short));
  if (!others.length || !id.startsWith(short)) return short;
  let n = short.length;
  while (n < id.length && others.some((other: string) => other.startsWith(id.slice(0, n)))) n++;
  return id.slice(0, n);
};

// A listing's rows each carry the ref that reaches them: a row whose short id
// another session shares gets the longer prefix, since `cast read <short id>`
// opens whichever match ranks first, often not the row that was listed.
export const withDistinctShortIds = async <T extends { id: unknown }>(
  ctx: LookupCtx,
  rows: T[]
): Promise<Array<T & { short_id: string }>> =>
  Promise.all(rows.map(async (row) => ({ ...row, short_id: await distinctShortRef(ctx, { _id: String(row.id) }) })));

// The rank for a lookup that also accepts teammates' sessions: the caller's
// own come first. A short id collides across people, and newest-first alone
// lets a teammate's newer session take a command meant for the caller's own.
export const callerFirst =
  (authUserId: { toString(): string } | string) =>
  (conversation: LookupRecord): number =>
    hasMatchingUser(conversation, authUserId) ? 0 : 1;

// Own-only resolver: the conversation must belong to the authenticated user. This is the
// default for every caller except `cast send`'s target lookup (which is team-aware).
export const findConversationByAnyRef = async (
  ctx: LookupCtx,
  ref: string,
  authUserId: { toString(): string } | string
): Promise<LookupRecord | null> =>
  findConversationByAnyRefWhere(ctx, ref, (conversation) =>
    hasMatchingUser(conversation, authUserId)
  );

// Access-ranked resolver for the read paths (`cast read`/summary/export, webGet,
// fork), where "found but not accessible" must stay distinguishable from "not
// found": instead of an accept predicate that hides inaccessible rows, this
// always returns SOME candidate when the ref matches, ranked own > accessible >
// anything (newest first within each rank), and the caller runs its usual
// access check on the result. A full conversation id wins outright; for a
// colliding short id this guarantees someone else's older conversation can
// never shadow the caller's own session.
export const resolveConversationRefRanked = async (
  ctx: LookupCtx,
  ref: string,
  authUserId: { toString(): string } | string,
  canAccess: (conversation: LookupRecord) => boolean | Promise<boolean>
): Promise<LookupRecord | null> => {
  const trimmed = (ref ?? "").trim();
  if (!trimmed) return null;

  try {
    const byId = await ctx.db.get(trimmed as any);
    if (byId) return byId;
  } catch {
    // Not a full Convex id — fall through to the short-id index.
  }

  // A session's own uuid (what `cast state` sends from inside it) is a ref
  // too, ranked with the short-id matches.
  const candidates = [
    ...(await shortIdCandidatesNewestFirst(ctx, trimmed)),
    ...(await sessionIdCandidatesNewestFirst(ctx, trimmed)),
  ];
  if (candidates.length <= 1) return candidates[0] ?? null;

  const own = candidates.find((c) => hasMatchingUser(c, authUserId));
  if (own) return own;
  for (const candidate of candidates) {
    if (await canAccess(candidate)) return candidate;
  }
  return candidates[0];
};

// Why an agent session id cannot say which conversation is acting: more than one of the caller's own holds it, which
// happens when a session was linked to a conversation that is not its own. Taking the newest would hand one session
// another's approvals, so whatever gives access or answers in a session's name refuses instead. Null when the ref is
// no session id, or names at most one of the caller's conversations.
export const sessionIdConflict = async (
  ctx: LookupCtx,
  ref: string | undefined,
  isCallers: (conversation: LookupRecord) => boolean | Promise<boolean>
): Promise<string | null> => {
  const sessionId = (ref ?? "").trim();
  if (!sessionId) return null;
  const own: LookupRecord[] = [];
  for (const candidate of await sessionIdCandidatesNewestFirst(ctx, sessionId)) {
    if (await isCallers(candidate)) own.push(candidate);
  }
  if (own.length < 2) return null;
  const refs = await Promise.all(own.map((c) => distinctShortRef(ctx, c)));
  return `This session's id is on ${own.length} of your conversations (${refs.join(", ")}), so codecast cannot tell which one is asking and refused. A restart of codecast on the session's machine and one new message to the session give each its own id again; leave the restart to a person.`;
};

/** sessionIdConflict among the conversations of one account. */
export const ownSessionIdConflict = (
  ctx: LookupCtx,
  ref: string | undefined,
  authUserId: { toString(): string } | string
): Promise<string | null> => sessionIdConflict(ctx, ref, (c) => hasMatchingUser(c, authUserId));

// The session a command's `--session` names. The CLI passes the agent's own session id when it detects one, and a
// person passes what codecast shows: a short id or a conversation id. The exact agent session id wins; any other
// reference resolves like every other session lookup, the caller's own sessions first on a shared short id. Ownership
// stays each caller's check.
export const conversationOfSessionRef = async (
  ctx: LookupCtx,
  ref: string,
  authUserId: { toString(): string } | string
): Promise<LookupRecord | null> => {
  const exact = await ctx.db
    .query("conversations")
    .withIndex("by_session_id", (q: any) => q.eq("session_id", ref))
    .first();
  return exact ?? (await findConversationByAnyRefWhere(ctx, ref, () => true, callerFirst(authUserId)));
};

// The session a write files something under (a card, a stack), named by `ref` as conversationOfSessionRef resolves
// it. A short id that several of the caller's own sessions share names none of them: the lookup hands back the newest
// twin, and a card asked that way lands in a session that never asked it (ct-86756: a Build hand's presenter asked
// "for session jx7agpk", a newer session of the same person took the card, and the run's gate, asking the hand, found
// none). The error names each twin by a ref that reaches it. Only the caller's own sessions count, and only when the
// ref chose one of them: a stranger's session sharing the prefix is never named (its title is not the caller's to
// read), and a ref that chose another account's session is left to the caller's access check.
export const writingSessionOfRef = async (
  ctx: LookupCtx,
  ref: string,
  authUserId: { toString(): string } | string
): Promise<{ conversation: LookupRecord | null; error?: string }> => {
  const conflict = await ownSessionIdConflict(ctx, ref, authUserId);
  if (conflict) return { conversation: null, error: conflict };
  const chosen = await conversationOfSessionRef(ctx, ref, authUserId);
  if (!chosen || !hasMatchingUser(chosen, authUserId)) return { conversation: chosen };
  const twins = (await otherShortIdMatches(ctx, ref, chosen)).filter((c) => hasMatchingUser(c, authUserId));
  if (!twins.length) return { conversation: chosen };
  const named = await nameTwins(ctx, ref, [chosen, ...twins]);
  return { conversation: null, error: `${ref.trim()} names ${named.length} of your sessions: ${named.join(", ")}. Pass the one you mean by its longer ref, or leave --session off inside that session.` };
};

// Sessions that share the short id `ref`, each by a ref that reaches it and a label (its title), for a refusal to
// list. A caller that lists sessions it may not read passes a `label` that keeps their titles back.
export const nameTwins = (
  ctx: LookupCtx,
  ref: string,
  twins: LookupRecord[],
  label: (conversation: LookupRecord) => string | undefined | Promise<string | undefined> = (c) => c.title
): Promise<string[]> =>
  Promise.all(twins.map(async (c) => {
    const distinct = await distinctShortRef(ctx, c);
    const said = await label(c);
    return `${distinct === ref.trim() ? String(c._id) : distinct}${said ? ` (${said})` : ""}`;
  }));
