// `cast decide stale` (pl-1239, ct-111802): a person's stale decision cards in a window, read-only. The rules are in
// shared/contracts/staleCards.ts; this reads the facts they need. The CLI asks one day at a time so a call stays small.
import { v } from "convex/values";
import { query } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { matchHandle } from "@codecast/shared/chat";
import { decisionSuperseded, newLineMemo } from "./lib/superseded";
import { userMayRead } from "./lib/decisionAccess";
import { emailHidden, personNamer } from "./lib/personNaming";
import { classifyStaleCards, isTypedWords, type CardFacts, type StaleCard } from "@codecast/shared/contracts/staleCards";

type Ctx = { db: any };

/** Whom the caller may count: themselves, or a member of a team they administer. */
async function personFor(ctx: Ctx, callerId: Id<"users">, ref: string | undefined): Promise<Doc<"users"> | { error: string }> {
  const me: Doc<"users"> | null = await ctx.db.get(callerId);
  if (!me) return { error: "Unauthorized" };
  if (!ref?.trim()) return me;
  const mine = await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", callerId)).collect();
  const candidates: Doc<"users">[] = [me];
  for (const m of mine.filter((m: any) => m.role === "admin")) {
    for (const t of await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", m.team_id)).collect()) {
      const u = await ctx.db.get(t.user_id);
      if (u && !u.is_bot && !candidates.some((c) => c._id === u._id)) candidates.push(u);
    }
  }
  const needle = ref.trim().replace(/^@/, "").toLowerCase();
  // The whole address typed by the caller names its person, hidden or not. A part of a hidden one (the @handle made
  // from it, the part before the @) names nobody.
  const hit = candidates.find((u) => String(u._id) === ref.trim() || (u.email ?? "").toLowerCase() === needle || (u.name ?? "").toLowerCase() === needle)
    ?? matchHandle(candidates, needle)
    ?? candidates.find((u) => !emailHidden(u) && (u.email ?? "").toLowerCase().split("@")[0] === needle);
  return hit ? (hit as Doc<"users">) : { error: `--user ${ref}: nobody by that name, email or @handle in a team you administer` };
}

const groupOf = (d: Doc<"session_decisions">) => String(d.task_id ?? d.workflow_run_id ?? d.conversation_id);

/** When the task last became done or dropped, while it still is. */
async function closedAt(ctx: Ctx, taskId: Id<"tasks">, memo: Map<string, Promise<number | undefined>>): Promise<number | undefined> {
  const key = String(taskId);
  if (!memo.has(key)) memo.set(key, (async () => {
    const task: Doc<"tasks"> | null = await ctx.db.get(taskId);
    if (!task || (task.status !== "done" && task.status !== "dropped")) return undefined;
    const rows = await ctx.db.query("task_history").withIndex("by_task_field", (q: any) => q.eq("task_id", taskId).eq("field", "status")).collect();
    const close = rows.filter((r: any) => r.new_value === "done" || r.new_value === "dropped").pop();
    return close?.created_at;
  })());
  return memo.get(key)!;
}

const PROMPT_SCAN = 500;

/** When the person's own words about a card first reached the record between its ask and `before`: a prompt they typed
 *  into its asking session (not a run's or codecast's card, whose session is not the asker), or a comment they left
 *  on its page, delivered to the session or not (sd-7325's answer never was). */
async function personSaidAt(ctx: Ctx, d: Doc<"session_decisions">, personId: Id<"users">, before: number): Promise<number | undefined> {
  const at: number[] = [];
  if (!d.workflow_run_id && !d.approval_card) {
    // A lead's thread can take hundreds of worker reports while a card waits; past PROMPT_SCAN the read stops short.
    const prompts: Doc<"messages">[] = await ctx.db.query("messages")
      .withIndex("by_conversation_nav_prompt", (q: any) => q.eq("conversation_id", d.conversation_id).eq("nav_prompt", true).gt("timestamp", d.created_at).lt("timestamp", before))
      .take(PROMPT_SCAN);
    // Typed by this person: a teammate's words in their own thread never settle a card that reached this person. A
    // row with no sender was typed in the session's own terminal, so it is its owner's.
    const conv: Doc<"conversations"> | null = await ctx.db.get(d.conversation_id);
    const theirs = (m: Doc<"messages">) => (m.from_user_id ?? conv?.user_id) === personId;
    const typed = prompts.find((m) => theirs(m) && isTypedWords(m.content));
    if (typed) at.push(typed.timestamp);
  }
  const page = d.report_slug ? await ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", d.report_slug)).first() : null;
  if (page) {
    const said = (await ctx.db.query("artifact_comments").withIndex("by_artifact", (q: any) => q.eq("artifact_id", page._id).gt("created_at", d.created_at).lt("created_at", before)).collect())
      .find((c: Doc<"artifact_comments">) => c.author_user_id === personId);
    if (said) at.push(said.created_at);
  }
  return at.length ? Math.min(...at) : undefined;
}

function factsOf(d: Doc<"session_decisions">): CardFacts {
  const label = d.answer_index !== undefined ? d.options[d.answer_index]?.label : undefined;
  const by = (d as any).answered_by as { kind?: string } | undefined;
  return {
    id: String(d._id),
    short_id: d.short_id,
    status: d.status,
    question: d.question,
    context_md: d.context_md,
    reask: d.reask,
    created_at: d.created_at,
    resolved_at: d.resolved_at,
    until_at: d.until?.at,
    group: groupOf(d),
    answer_label: label ?? d.answer_text,
    resolved_by_person: !!d.resolved_by && (!by?.kind || by.kind === "user"),
  };
}

/** The person's stale cards among those that reached their queue: the ones still waiting (`pending`), or those that
 *  left it in [from, to), each with the span it was stale over. Another person's cards count only where `readerId`
 *  may read them (userMayRead), so an admin never sees ids from that person's other workspaces. */
export async function staleCardsOf(ctx: Ctx, personId: Id<"users">, from: number, to: number, pending: boolean, readerId: Id<"users"> = personId): Promise<{ read: number; stale: StaleCard[]; now: number }> {
  const now = Date.now();
  const readable = async (d: Doc<"session_decisions">) => readerId === personId || (await userMayRead(ctx, readerId, d as any));
  const inbox: Doc<"decision_inbox">[] = pending
    ? await ctx.db.query("decision_inbox").withIndex("by_user_status", (q: any) => q.eq("user_id", personId).eq("status", "pending")).collect()
    : await ctx.db.query("decision_inbox").withIndex("by_user_status_at", (q: any) => q.eq("user_id", personId).eq("status", "done").gte("status_at", from).lt("status_at", to)).collect();
  const rows: Doc<"session_decisions">[] = [];
  for (const i of inbox) {
    const d: Doc<"session_decisions"> | null = await ctx.db.get(i.decision_id);
    if (d && !d.trial && (await readable(d))) rows.push(d);
  }
  // The approvals a re-ask may repeat sit in the same group, often before the window.
  const earlier = new Map<string, Doc<"session_decisions">>();
  for (const g of new Set(rows.map(groupOf))) {
    const d = rows.find((r) => groupOf(r) === g)!;
    const answered: Doc<"session_decisions">[] = d.task_id
      ? await ctx.db.query("session_decisions").withIndex("by_task", (q: any) => q.eq("task_id", d.task_id).eq("status", "answered")).collect()
      : await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", d.conversation_id).eq("status", "answered")).collect();
    for (const a of answered) if (groupOf(a) === g && !rows.some((r) => r._id === a._id) && (await readable(a))) earlier.set(String(a._id), a);
  }
  const closedMemo = new Map<string, Promise<number | undefined>>();
  const lineMemo = newLineMemo();
  const facts: CardFacts[] = [];
  for (const d of rows) {
    const f = factsOf(d);
    if (d.task_id) f.task_closed_at = await closedAt(ctx, d.task_id, closedMemo);
    if (d.status === "dismissed" && f.resolved_by_person && d.resolved_at) f.person_said_at = await personSaidAt(ctx, d, personId, d.resolved_at);
    if (d.status === "pending" && d.workflow_run_id) {
      const run: Doc<"workflow_runs"> | null = await ctx.db.get(d.workflow_run_id);
      const waits = run?.status === "paused" && (!d.gate_node_id || run.gate_node_id === d.gate_node_id);
      f.hidden_now = !!waits && !!(await decisionSuperseded(ctx, d, lineMemo));
    }
    facts.push(f);
  }
  const counted = new Set(rows.map((r) => String(r._id)));
  const stale = classifyStaleCards([...facts, ...[...earlier.values()].map(factsOf)], now).filter((s) => counted.has(s.id));
  return { read: rows.length, stale, now };
}

/** `cast decide stale`'s read: one window of the caller's stale cards, or (--user) a member's of a team they administer. */
export const forCli = query({
  args: { api_token: v.string(), user: v.optional(v.string()), from: v.number(), to: v.number(), pending: v.optional(v.boolean()), time_passed: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { error: "Unauthorized" };
    const person = await personFor(ctx, auth.userId, args.user);
    if ("error" in person) return person;
    const { read, stale, now } = await staleCardsOf(ctx, person._id, args.from, args.to, !!args.pending, auth.userId);
    // A cast from before this kind breaks on one it does not know, so only one that asks for it gets it.
    const known = args.time_passed ? stale : stale.filter((s) => s.kind !== "time_passed");
    return { person: { name: await personNamer(ctx, auth.userId).name(person) }, now, read, stale: known };
  },
});
