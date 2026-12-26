import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../functions";
import { inboxVisibilityFields } from "../inboxProjection";
import { checkConversationAccess, type AccessLevel } from "../privacy";
import { personNameForAccess } from "./conversationBasics";
import { personNamer } from "./personNaming";

/**
 * The session a fork came from, as the fork's page draws it. `access` is the
 * reader's level on the fork. A link reader who cannot open the parent gets its
 * id and its person's name; the page then says "forked from @name".
 */
export async function forkedFromDetails(ctx: QueryCtx, viewerId: Id<"users"> | null, access: AccessLevel, parentId: Id<"conversations"> | null | undefined) {
  const parent = parentId ? await ctx.db.get(parentId) : null;
  if (!parent) return null;
  const origin = {
    conversation_id: parent._id,
    username: await personNameForAccess(await ctx.db.get(parent.user_id), access, personNamer(ctx, viewerId)),
  };
  const opensParent = (await checkConversationAccess(ctx, viewerId, parent)) !== "denied";
  if (access === "shared" && !opensParent) return origin;
  return {
    ...origin,
    title: parent.title,
    // The parent's share link is the parent owner's grant: hand it only to
    // a viewer who can already open the parent, so a fork never spreads it
    // further and rotating it still revokes past holders.
    share_token: opensParent ? parent.share_token : undefined,
    // Triage state for the client-side parent preload (same contract as
    // mapForkDetails): a stashed/dismissed parent must seed as such, not
    // as an active row that flashes into the inbox at boot.
    ...inboxVisibilityFields(parent),
  };
}
