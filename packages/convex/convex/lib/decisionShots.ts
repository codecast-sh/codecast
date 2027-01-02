// The pictures on a design card (shared/contracts/designCard): their stored shape, whether the card may show them, and
// who they open for. A picture is a closed one (closedPictures.ts), open to people of its session's workspace. Once a card
// shows it, it opens as the card's own pages do (cardPages.memberGateAdmits): for the card's team and whoever may read
// the card, asked of the card on every read, so a picture is never more open than the page beside it.
import { closedPictureToken } from "@codecast/shared/contracts/closedPictures";
import { cardShotTokens, invalidShots, type DesignShot } from "@codecast/shared/contracts/designCard";
import type { Doc, Id } from "../_generated/dataModel";
import { isTeamMember } from "../privacy";
import { userMayRead } from "./decisionAccess";
import { decisionPageTeam } from "./decisionTeam";
import { siteUrl } from "./siteUrl";

type Ctx = { db: any };
type Card = Doc<"session_decisions">;
type Picture = Doc<"closed_pictures">;
type Shown = { options: Array<{ label: string; page_slug?: string; shots?: DesignShot[] }>; today_shots?: DesignShot[] };

export { shotsValidator } from "./shotsValidator";

/** Cards one picture keeps, the newest: a screen shown on card after card. */
const MAX_CARDS = 20;

const pictureByToken = (ctx: Ctx, token: string): Promise<Picture | null> =>
  ctx.db.query("closed_pictures").withIndex("by_token", (q: any) => q.eq("token", token)).first();

/** Why a card may not show these pictures, or null. Only the asker's own go on a card: one that named somebody else's
 *  would open it for the card's readers. */
export async function shotsRefusal(ctx: Ctx, shown: Shown, by: ReadonlyArray<Id<"users">>): Promise<string | null> {
  const invalid = invalidShots(shown, siteUrl());
  if (invalid) return invalid;
  for (const token of cardShotTokens(shown, siteUrl())) {
    const picture = await pictureByToken(ctx, token);
    if (!picture || !by.some((id) => String(id) === String(picture.user_id))) return `No picture of yours has the address ${siteUrl()}/i/${token}`;
  }
  return null;
}

/** After a card is asked or edited: its pictures open for its readers. */
export async function bindCardShots(ctx: Ctx, card: Card): Promise<void> {
  for (const token of cardShotTokens(card, siteUrl())) {
    const picture = await pictureByToken(ctx, token);
    if (!picture || picture.card_ids?.some((id) => String(id) === String(card._id))) continue;
    await ctx.db.patch(picture._id, { card_ids: [...(picture.card_ids ?? []), card._id].slice(-MAX_CARDS) });
  }
}

/** Whether a card that shows this picture now opens it for `userId`. */
export async function cardOpensPicture(ctx: Ctx, userId: Id<"users">, picture: Picture): Promise<boolean> {
  for (const id of picture.card_ids ?? []) {
    const card: Card | null = await ctx.db.get(id);
    if (!card || !cardShotTokens(card, siteUrl()).includes(picture.token)) continue;
    const team = await decisionPageTeam(ctx, card);
    if (team && (await isTeamMember(ctx as any, userId, team))) return true;
    if (await userMayRead(ctx, userId, card)) return true;
  }
  return false;
}

type Option = Card["options"][number];

/** An option an edit gives again in the same words, with what it was posted with and the edit does not name: the gate edge
 *  it takes, and its design (its pictures and the prototype beside them). */
export function keepOption(o: Option, was: Option | undefined): Option {
  return {
    ...o,
    ...(!o.route && was?.route ? { route: was.route } : {}),
    ...(!o.shots && was?.shots ? { shots: was.shots, ...(!o.page_slug && was.page_slug ? { page_slug: was.page_slug } : {}) } : {}),
  };
}
