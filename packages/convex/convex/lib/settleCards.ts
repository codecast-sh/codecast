import type { Doc } from "../_generated/dataModel";
import { entityRefsInText } from "@codecast/shared/entities";
import { teamReadLevel } from "../privacy";
import { everyMemberMayRead, userMayRead } from "./decisionAccess";
import { isPriorityCard } from "./priorityCardAccess";

type Card = Doc<"session_decisions">;

/** A decision card as the check is told of it. Open: whose answer it waits for, a person or a role by name, and whether
 *  another session asked it. Closed: that it is, and how. */
export type SettleCard = { id: string; holder?: string; elsewhere?: true; closed?: "answered" | "withdrawn" };

/** How many cards a settle check is told about: the session's own first, then those it names. */
export const SETTLE_CARDS = 8;

const CLOSED: Partial<Record<Card["status"], SettleCard["closed"]>> = { answered: "answered", dismissed: "withdrawn", withdrawn: "withdrawn" };

/** What the check may be told of a card, since it can end up in the session's summary. Its runner and its people, and
 *  its team when it is shared with them, must all be able to read the card, or nothing is told. Whoever holds the session's
 *  link reads the summary and not the card, so there another session's card goes without its holder: that it is asked
 *  elsewhere is all the check needs (jx79y09p2). */
async function summaryReadersMayRead(ctx: any, conv: Doc<"conversations">, card: Card, people: string[]): Promise<"named" | "unnamed" | null> {
  if (isPriorityCard(card)) return null;
  const level = await teamReadLevel(ctx, conv);
  // The session's readers are its own card's, unless the team sees the summary alone or the card is a code change's.
  if (String(card.conversation_id) === String(conv._id) && !card.change_id && level !== "summary") return "named";
  if (level !== "none" && !(await everyMemberMayRead(ctx, card, `team:${conv.team_id}`))) return null;
  for (const id of new Set([String(conv.user_id), ...people])) if (!(await userMayRead(ctx, id as Doc<"users">["_id"], card))) return null;
  return conv.share_token ? "unnamed" : "named";
}

/** The session's own open cards and every one `texts` name, open with who holds it or closed. The agent seldom says whose a card
 *  is, and a name beside one ("you, Samvit or Jason may press") is often someone who may answer, not whom it waits for.
 *  Nor does it say that another session asked it, or that it has been answered since.
 *  `people` are the ids of those the check is told the session belongs to. What may be told of each card:
 *  summaryReadersMayRead. */
export async function settleCards(ctx: any, conv: Doc<"conversations">, people: string[], texts: string[]): Promise<SettleCard[]> {
  const own: Card[] = await ctx.db.query("session_decisions")
    .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id).eq("status", "pending")).order("desc").take(SETTLE_CARDS);
  const named = [...new Set(entityRefsInText(texts.join("\n")).flatMap((r) => (/^sd-\d+$/.test(r.id) ? [r.id] : [])))].slice(0, SETTLE_CARDS);
  const found: (Card | null)[] = await Promise.all(named.map((id) => ctx.db.query("session_decisions").withIndex("by_short_id", (q: any) => q.eq("short_id", id)).first()));
  const tells = (d: Card | null): d is Card => !!d?.short_id && (d.status === "pending" ? !!d.holder : !!CLOSED[d.status]);
  const cards = [...new Map([...own, ...found].filter(tells).map((d) => [d.short_id!, d])).values()].slice(0, SETTLE_CARDS);
  const told = await Promise.all(cards.map(async (d): Promise<SettleCard | null> => {
    const may = await summaryReadersMayRead(ctx, conv, d, people);
    if (!may) return null;
    const id = d.short_id!;
    if (CLOSED[d.status]) return { id, closed: CLOSED[d.status] };
    const elsewhere = String(d.conversation_id) !== String(conv._id) ? { elsewhere: true as const } : {};
    const holder = may === "named" ? ((await ctx.db.get(d.holder!.id as any))?.name as string | undefined) : undefined;
    return holder ? { id, holder, ...elsewhere } : elsewhere.elsewhere ? { id, ...elsewhere } : null;
  }));
  return told.filter((c): c is SettleCard => c !== null);
}
