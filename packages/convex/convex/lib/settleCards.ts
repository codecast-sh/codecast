import type { Doc } from "../_generated/dataModel";
import { entityRefsInText } from "@codecast/shared/entities";

/** An open decision card and whose answer it waits for: a person, or a role by name. */
export type SettleCard = { id: string; holder: string };

/** How many cards a settle check is told about: the session's own first, then those it names. */
export const SETTLE_CARDS = 8;

/** The session's own open cards and the open ones `texts` name, with who holds each. The agent seldom says whose a card
 *  is, and a name beside one ("you, Samvit or Jason may press") is often someone who may answer, not whom it waits for.
 *  Only cards of the session's own team or person are told. */
export async function settleCards(ctx: any, conv: Doc<"conversations">, texts: string[]): Promise<SettleCard[]> {
  type Card = Doc<"session_decisions">;
  const own: Card[] = await ctx.db.query("session_decisions")
    .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id).eq("status", "pending")).order("desc").take(SETTLE_CARDS);
  const named = [...new Set(entityRefsInText(texts.join("\n")).flatMap((r) => (/^sd-\d+$/.test(r.id) ? [r.id] : [])))].slice(0, SETTLE_CARDS);
  const found: (Card | null)[] = await Promise.all(named.map((id) => ctx.db.query("session_decisions").withIndex("by_short_id", (q: any) => q.eq("short_id", id)).first()));
  const told = (d: Card | null): d is Card => d?.status === "pending" && !!d.short_id && !!d.holder
    && (String(d.user_id) === String(conv.user_id) || (!!conv.team_id && String(d.team_id ?? "") === String(conv.team_id)));
  const cards = [...new Map([...own, ...found].filter(told).map((d) => [d.short_id!, d])).values()].slice(0, SETTLE_CARDS);
  const held = await Promise.all(cards.map(async (d) => ({ id: d.short_id!, holder: (await ctx.db.get(d.holder!.id as any))?.name as string | undefined })));
  return held.flatMap((c) => (c.holder ? [{ id: c.id, holder: c.holder }] : []));
}
