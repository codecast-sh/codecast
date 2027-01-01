import type { Doc } from "../_generated/dataModel";
import { entityRefsInText } from "@codecast/shared/entities";
import { teamReadLevel } from "../privacy";
import { listSessionOwnerIds } from "../sessionOwners";
import { everyMemberMayRead, userMayRead } from "./decisionAccess";
import { isPriorityCard } from "./priorityCardAccess";

type Card = Doc<"session_decisions">;

/** An open decision card and whose answer it waits for: a person or a role by name, or UNNAMED. */
export type SettleCard = { id: string; holder: string };

/** How many cards a settle check is told about: the session's own first, then those it names. */
export const SETTLE_CARDS = 8;

/** A holder who is none of the session's people, for a check whose summary a link holder reads. */
export const UNNAMED = "a colleague";

/** What the check may be told of a card, since it can end up in the session's summary. Its runner and owners, and its
 *  team when it is shared with them, must all be able to read the card, or nothing is told. Whoever holds the session's
 *  link reads the summary and not the card, so there the holder goes unnamed: that it is none of the session's people
 *  is all the check needs (jx79y09p2). */
async function summaryReadersMayRead(ctx: any, conv: Doc<"conversations">, card: Card, people: string[]): Promise<"named" | "unnamed" | null> {
  if (isPriorityCard(card)) return null;
  const level = await teamReadLevel(ctx, conv);
  // The session's readers are its own card's, unless the team sees the summary alone or the card is a code change's.
  if (String(card.conversation_id) === String(conv._id) && !card.change_id && level !== "summary") return "named";
  if (level !== "none" && !(await everyMemberMayRead(ctx, card, `team:${conv.team_id}`))) return null;
  for (const id of people) if (!(await userMayRead(ctx, id as Doc<"users">["_id"], card))) return null;
  if (!conv.share_token) return "named";
  return people.includes(String(card.holder!.id)) ? null : "unnamed";
}

/** The session's own open cards and the open ones `texts` name, with who holds each. The agent seldom says whose a card
 *  is, and a name beside one ("you, Samvit or Jason may press") is often someone who may answer, not whom it waits for.
 *  What may be told of each: summaryReadersMayRead. */
export async function settleCards(ctx: any, conv: Doc<"conversations">, texts: string[]): Promise<SettleCard[]> {
  const own: Card[] = await ctx.db.query("session_decisions")
    .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id).eq("status", "pending")).order("desc").take(SETTLE_CARDS);
  const named = [...new Set(entityRefsInText(texts.join("\n")).flatMap((r) => (/^sd-\d+$/.test(r.id) ? [r.id] : [])))].slice(0, SETTLE_CARDS);
  const found: (Card | null)[] = await Promise.all(named.map((id) => ctx.db.query("session_decisions").withIndex("by_short_id", (q: any) => q.eq("short_id", id)).first()));
  const open = (d: Card | null): d is Card => d?.status === "pending" && !!d.short_id && !!d.holder;
  const cards = [...new Map([...own, ...found].filter(open).map((d) => [d.short_id!, d])).values()].slice(0, SETTLE_CARDS);
  if (!cards.length) return [];
  const people = [...new Set([conv.user_id, ...(await listSessionOwnerIds(ctx, conv._id))].map(String))];
  const held = await Promise.all(cards.map(async (d) => {
    const may = await summaryReadersMayRead(ctx, conv, d, people);
    return { id: d.short_id!, holder: may === "named" ? ((await ctx.db.get(d.holder!.id as any))?.name as string | undefined) : may === "unnamed" ? UNNAMED : undefined };
  }));
  return held.flatMap((c) => (c.holder ? [{ id: c.id, holder: c.holder }] : []));
}
