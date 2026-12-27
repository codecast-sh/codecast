// A card whose own time has passed (shared/contracts/decisionUntil.ts) stays open and answerable, and says so. Somebody
// who can update it is told, once per time: the session that asked, else another live session on its task, else, as a
// task, the role that answers for its flow. Only then does the card tell its reader so (`until.told`).
import type { Doc } from "./_generated/dataModel";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { untilPassed, untilTime, type UntilTold } from "@codecast/shared/contracts/decisionUntil";
import { ownerOf, OWNER_WINDOW_MS } from "./cardRescue";
import { teamMayRead } from "./lib/decisionAccess";
import { enqueuePendingMessage } from "./pendingMessages";
import { createTaskAs } from "./tasks";

type Card = Doc<"session_decisions">;

function passedText(card: Card, task: Doc<"tasks"> | null, asker: Doc<"conversations"> | null, to: UntilTold["to"], quote: boolean): string {
  const handle = card.short_id ?? String(card._id);
  const from = asker?.short_id ?? String(card.conversation_id);
  const edit = `cast decide edit ${handle}${to === "asker" ? "" : ` --session ${from}`}`;
  const until = card.until!;
  const who = to === "asker" ? "" : ` ${from}, the session that asked it, could not be reached, so the card is yours to bring up to date.`;
  return [
    `The time to answer ${handle}${quote ? ` ("${card.question}")` : ""}${task ? ` on ${task.short_id}` : ""} has passed: ${untilTime(until.at, "UTC")}. Nobody has answered. The card is still open and now says so.${who}`,
    quote && until.then ? `It said this happens without an answer: "${until.then}"` : "",
    "The time passing is not an answer: nobody chose anything. Do one of these now:",
    card.run
      ? `- Still needed: withdraw it and ask again with a time that holds, since a card that runs a command cannot be edited.`
      : `- Only the time was wrong: \`${edit} --until "<new time>"\`. The card stays in the queue.\n- What an answer can still do has changed: rewrite the card with \`${edit}\` and a new \`--until\`. Changed words are read again before the person sees them.`,
    `- It no longer needs an answer: \`cast decide cancel ${handle}\`.`,
  ].filter(Boolean).join("\n");
}

type Outcome = "told" | "waiting" | "no";

/** Has this owner heard? The first ask sends the message; later ones read whether it arrived. One that has not arrived
 *  in its window (a machine that is off) leaves the card to the next owner. Throws when the send is refused. */
async function tell(ctx: any, card: Card, to: UntilTold["to"], now: number): Promise<Outcome> {
  const owner = await ownerOf(ctx, card, to);
  if (!owner) return "no";
  const client_id = `card-until:${card._id}:${card.until!.at}`;
  if (owner.to !== "role") {
    let sent: Doc<"pending_messages"> | null = await ctx.db.query("pending_messages").withIndex("by_conversation_client_id", (q: any) => q.eq("conversation_id", owner.session._id).eq("client_id", client_id)).first();
    const sentAt = sent?.created_at;
    if (sent?.merged_into) sent = await ctx.db.get(sent.merged_into);
    if (sent && (sent.status === "delivered" || sent.status === "injected")) return "told";
    if (sentAt !== undefined) return sent && (sent.status === "pending" || sent.status === "held") && now - sentAt < OWNER_WINDOW_MS[owner.to] ? "waiting" : "no";
  }
  const task: Doc<"tasks"> | null = card.task_id ? await ctx.db.get(card.task_id) : null;
  const asker: Doc<"conversations"> | null = await ctx.db.get(card.conversation_id);
  if (owner.to === "role") {
    // A task in the team's workspace is the whole team's to read, which the card may not be.
    const quote = !card.team_id || (await teamMayRead(ctx, card));
    await createTaskAs(ctx, card.user_id, {
      title: `The time on card ${card.short_id} has passed and no session is left to update it`,
      description: passedText(card, task, asker, to, quote),
      task_type: "bug",
      assignee: `@${owner.role.handle}`,
      labels: ["stuck-card"],
      ...(card.team_id ? { workspace: "team" as const, team_id: card.team_id } : { workspace: "personal" as const }),
      client_key: client_id,
    }, { source: "agent" });
    return "told";
  }
  await enqueuePendingMessage(ctx, owner.session, card.user_id, {
    content: formatSessionMessage("unknown", passedText(card, task, asker, to, true), { name: "codecast" }),
    client_id,
    human: false,
  });
  return "waiting";
}

/** One look at a card whose time passed: whom it was sent to or is known to have reached, or null. The card says that
 *  somebody was told only once the message arrived (`until.told`), which the next sweep sees. */
export async function tellPassed(ctx: any, card: Card, now: number): Promise<UntilTold["to"] | null> {
  if (card.status !== "pending" || !card.until || card.until.told || !untilPassed(card.until, now)) return null;
  for (const to of ["asker", "holder", "role"] as const) {
    let outcome: Outcome = "no";
    try {
      outcome = await tell(ctx, card, to, now);
    } catch (e) {
      console.error(`[tellPassed] ${card.short_id} ${to}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (outcome === "no") continue;
    if (outcome === "told") await ctx.db.patch(card._id, { until: { ...card.until, told: { to, at: now } } });
    return to;
  }
  return null;
}
