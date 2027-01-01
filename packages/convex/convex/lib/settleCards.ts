import type { Doc } from "../_generated/dataModel";
import { entityRefsInText } from "@codecast/shared/entities";
import { teamReadLevel } from "../privacy";
import { listSessionOwnerIds } from "../sessionOwners";
import { everyMemberMayRead, userMayRead } from "./decisionAccess";
import { isPriorityCard } from "./priorityCardAccess";

type Card = Doc<"session_decisions">;

/** An open decision card and whose answer it waits for: a person, or a role by name. */
export type SettleCard = { id: string; holder: string };

/** How many cards a settle check is told about: the session's own first, then those it names. */
export const SETTLE_CARDS = 8;

/** Whether everyone who reads the session's summary may read the card: what the check is told can end up in it. Those
 *  are its runner and owners, its team when it is shared with them, and whoever holds its link. */
async function summaryReadersMayRead(ctx: any, conv: Doc<"conversations">, card: Card): Promise<boolean> {
  if (isPriorityCard(card)) return false;
  const level = await teamReadLevel(ctx, conv);
  // The session's readers are its own card's, unless the team sees the summary alone or the card is a code change's.
  if (String(card.conversation_id) === String(conv._id) && !card.change_id && level !== "summary") return true;
  if (conv.share_token) return false;
  if (level !== "none" && !(await everyMemberMayRead(ctx, card, `team:${conv.team_id}`))) return false;
  for (const id of new Set([conv.user_id, ...(await listSessionOwnerIds(ctx, conv._id))])) if (!(await userMayRead(ctx, id, card))) return false;
  return true;
}

/** The session's own open cards and the open ones `texts` name, with who holds each. The agent seldom says whose a card
 *  is, and a name beside one ("you, Samvit or Jason may press") is often someone who may answer, not whom it waits for.
 *  Only cards every reader of the session's summary may read are told (summaryReadersMayRead). */
export async function settleCards(ctx: any, conv: Doc<"conversations">, texts: string[]): Promise<SettleCard[]> {
  const own: Card[] = await ctx.db.query("session_decisions")
    .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id).eq("status", "pending")).order("desc").take(SETTLE_CARDS);
  const named = [...new Set(entityRefsInText(texts.join("\n")).flatMap((r) => (/^sd-\d+$/.test(r.id) ? [r.id] : [])))].slice(0, SETTLE_CARDS);
  const found: (Card | null)[] = await Promise.all(named.map((id) => ctx.db.query("session_decisions").withIndex("by_short_id", (q: any) => q.eq("short_id", id)).first()));
  const open = (d: Card | null): d is Card => d?.status === "pending" && !!d.short_id && !!d.holder;
  const cards = [...new Map([...own, ...found].filter(open).map((d) => [d.short_id!, d])).values()].slice(0, SETTLE_CARDS);
  const held = await Promise.all(cards.map(async (d) => ({ id: d.short_id!, holder: (await summaryReadersMayRead(ctx, conv, d)) ? ((await ctx.db.get(d.holder!.id as any))?.name as string | undefined) : undefined })));
  return held.flatMap((c) => (c.holder ? [{ id: c.id, holder: c.holder }] : []));
}
