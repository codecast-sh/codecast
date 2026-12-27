// A card whose own time has passed (shared/contracts/decisionUntil.ts) stays open and answerable, and says so. Somebody
// who can update it is told, once per time: the session that asked, else another live session on its task, else, as a
// task, the role that answers for its flow. Only then does the card tell its reader so (`until.told`).
import type { Doc } from "./_generated/dataModel";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { untilPassed, untilTime, type UntilTold } from "@codecast/shared/contracts/decisionUntil";
import { ownerOf } from "./cardRescue";
import { enqueuePendingMessage } from "./pendingMessages";
import { createTaskAs } from "./tasks";

type Card = Doc<"session_decisions">;

function passedText(card: Card, task: Doc<"tasks"> | null, asker: Doc<"conversations"> | null, to: UntilTold["to"]): string {
  const handle = card.short_id ?? String(card._id);
  const from = asker?.short_id ?? String(card.conversation_id);
  const edit = `cast decide edit ${handle}${to === "asker" ? "" : ` --session ${from}`}`;
  const until = card.until!;
  const who = to === "asker" ? "" : ` ${from}, the session that asked it, is gone, so the card is yours to bring up to date.`;
  return [
    `The time to answer ${handle} ("${card.question}")${task ? ` on ${task.short_id}` : ""} has passed: ${untilTime(until.at, "UTC")}. Nobody has answered. The card is still open and now says so.${who}`,
    until.then ? `It said this happens without an answer: "${until.then}"` : "",
    "The time passing is not an answer: nobody chose anything. Do one of these now:",
    card.run
      ? `- Still needed: withdraw it and ask again with a time that holds, since a card that runs a command cannot be edited.`
      : `- Only the time was wrong: \`${edit} --until "<new time>"\`. The card stays in the queue.\n- What an answer can still do has changed: rewrite the card with \`${edit}\` and a new \`--until\`. Changed words are read again before the person sees them.`,
    `- It no longer needs an answer: \`cast decide cancel ${handle}\`.`,
  ].filter(Boolean).join("\n");
}

/** Tells one owner. Throws when the send is refused, so the next one is tried. */
async function tell(ctx: any, card: Card, to: UntilTold["to"]): Promise<boolean> {
  const owner = await ownerOf(ctx, card, to);
  if (!owner) return false;
  const task: Doc<"tasks"> | null = card.task_id ? await ctx.db.get(card.task_id) : null;
  const asker: Doc<"conversations"> | null = await ctx.db.get(card.conversation_id);
  const body = passedText(card, task, asker, to);
  if (owner.to === "role") {
    await createTaskAs(ctx, card.user_id, {
      title: `The time on card ${card.short_id} has passed and no session is left to update it`,
      description: body,
      task_type: "bug",
      assignee: `@${owner.role.handle}`,
      labels: ["stuck-card"],
      ...(card.team_id ? { workspace: "team" as const, team_id: card.team_id } : { workspace: "personal" as const }),
      client_key: `card-until:${card._id}:${card.until!.at}`,
    }, { source: "agent" });
    return true;
  }
  await enqueuePendingMessage(ctx, owner.session, card.user_id, {
    content: formatSessionMessage("unknown", body, { name: "codecast" }),
    client_id: `card-until:${card._id}:${card.until!.at}`,
    human: false,
  });
  return true;
}

/** Tells whoever can update the card that its time passed. Returns whom, or null when it has not, somebody already
 *  knows, or nobody could be told (the next sweep tries again, and the card claims nothing meanwhile). */
export async function tellPassed(ctx: any, card: Card, now: number): Promise<UntilTold["to"] | null> {
  if (card.status !== "pending" || !card.until || card.until.told || !untilPassed(card.until, now)) return null;
  for (const to of ["asker", "holder", "role"] as const) {
    try {
      if (!(await tell(ctx, card, to))) continue;
    } catch (e) {
      console.error(`[tellPassed] ${card.short_id} ${to}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    await ctx.db.patch(card._id, { until: { ...card.until, told: { to, at: now } } });
    return to;
  }
  return null;
}
