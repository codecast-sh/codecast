// Who may read a call's record. A leaf beside callRooms, so access checks
// (priorities, triggers) do not load the call reading and recording modules.
import type { Doc, Id } from "../_generated/dataModel";
import { isRoomlessKey, sessionRoomConversationId, parseRoomKey } from "@codecast/shared/contracts";
import { canReadRoomlessCall, authorizeRoomNoGrant, authorizeRoom } from "../callRooms";
import { isTeamMember } from "../privacy";
import { teamHasFeature } from "./teamFeatureGuard";

/** May `userId` read this call's record? Two doors: the room's own
 *  membership rules (no invite grant — a grant admits its guest to the
 *  running huddle, never to everything the room ever recorded), or having
 *  BEEN in it: the words you sat through stay yours after the huddle ends,
 *  guest or not — while you remain on the call's team. Leaving the team
 *  closes this door like every other (and keeps list and get agreeing:
 *  listCallsCore only walks the viewer's current teams). participants[] is
 *  the scribe's attribution list — built from speaker ids the scribe client
 *  reports (appendSegments), not server-derived — so this second door
 *  trusts the scribe, which already holds the words. A guest who never
 *  spoke leaves no participant row and loses the record when the huddle
 *  ends: accepted. */
export async function canReadCall(
  ctx: any,
  userId: Id<"users">,
  t: Doc<"transcripts">,
  opts: { liveDoor?: boolean } = {},
): Promise<boolean> {
  // A RECORDING IS ITS CREATOR'S and the teammates it identified (its
  // recorded_people: the Slack huddle it was announced in, a voice match), and for the
  // creator no team door and no feature gate — a person recording the meeting in the room around
  // them has not published anything to anybody. `rec_shared` is the creator
  // having said otherwise: the recording was triaged into its team, and
  // teammates read it under the ordinary team door, feature gate included.
  // A MEETING BOT'S CALL is its sender's the same way, plus a participant
  // door for a teammate the bot heard speak (callRooms.canReadRoomlessCall).
  if (isRoomlessKey(t.room_key)) return await canReadRoomlessCall(ctx, userId, t);
  // The people in it: whoever spoke, whoever scribed it (started_by), and
  // whoever a recording of it showed
  // (recorded_people: seated while it was filmed, the presser included,
  // even when they came in on an invite grant, never spoke, or transcription
  // was off). Still only while they are on the team with calls on. The scope
  // is the whole call, not the stretch they sat in: anyone filmed in any part
  // of it may read all of it, every run and the full transcript, the way a
  // speaker always could.
  if (
    (t.participants ?? []).some((p) => String(p.id) === String(userId)) ||
    (t.recorded_people ?? []).some((id) => String(id) === String(userId)) ||
    String(t.started_by) === String(userId)
  ) {
    return (
      (await isTeamMember(ctx, userId, t.team_id)) &&
      (await teamHasFeature(ctx, t.team_id, "calls"))
    );
  }
  // A huddle about your own session that feeds that session (its own route,
  // carried or owed) is yours to read: its words are your session's, and a
  // scribe handover (releaseScribe) can leave you neither speaker nor scribe.
  // A private huddle a teammate chose on your session withheld that route,
  // so it stays with the people in it. A route someone removed leaves no
  // trace, and then this door stays shut.
  const own = sessionRoomConversationId(t.room_key);
  if (own && (t.own_route_owed || t.routes.some((r) => r.kind === "session" && r.target === own))) {
    const conversation = await ctx.db.get(own as Id<"conversations">);
    if (
      conversation &&
      String(conversation.user_id) === String(userId) &&
      (await isTeamMember(ctx, userId, t.team_id)) &&
      (await teamHasFeature(ctx, t.team_id, "calls"))
    ) {
      return true;
    }
  }
  // A private huddle's record is the people in it. The room's membership
  // reaches the team (a team-visible session, a public channel) everywhere
  // but a people room, whose key names exactly the people it was for.
  const membershipReads = !t.private || parseRoomKey(t.room_key)?.kind === "dm";
  if (membershipReads && (await authorizeRoomNoGrant(ctx, userId, t.room_key)).ok) return true;
  // The huddle running now reads like the huddle: whoever its door admits
  // (the open door, a ring) may read the words being said in it, the way they
  // could walk in and hear them. That is this run only. Once it ends, the
  // doors above decide, so a walk-in who never spoke loses it as before.
  // The words only: a call's recordings pass `liveDoor: false`, so walking
  // past an occupied room never opens its video or its delete.
  return opts.liveDoor !== false && t.status === "live" && (await authorizeRoom(ctx, userId, t.room_key)).ok;
}
