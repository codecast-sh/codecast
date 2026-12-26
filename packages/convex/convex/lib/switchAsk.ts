// The ask-first notice of the account switch: sessions are parked on a usage limit, and a named account has room.
import { describeDecision, type RecoveryDecision } from "@codecast/shared/contracts";
import type { Doc, Id } from "../_generated/dataModel";
import { poolMasks } from "./poolLogins";
import { deliverSessionNotification, deliverSessionNotificationToParties } from "./sessionNotify";

const PARKED = "Sessions are parked on a usage limit.";

/** The question leads the body too: the in-app list stores only the body, the title reaches the phone push alone. It
 *  names a login, so only the person whose accounts they are gets it. The session's other parties hear that it waits. */
export async function notifySwitchAsk(
  ctx: { db: any },
  ownerId: Id<"users">,
  deviceId: string,
  anchor: Doc<"conversations">,
  profile: string,
  proposal: RecoveryDecision,
): Promise<void> {
  const masks = await poolMasks(ctx, ownerId);
  const ask = `Switch to ${masks.name(profile, deviceId)}?`;
  const why = describeDecision(masks.decision(proposal, deviceId)) ?? PARKED;
  await deliverSessionNotification(ctx, ownerId, anchor._id, "session_error", ask, `${ask} ${why}`);
  await deliverSessionNotificationToParties(
    ctx,
    anchor,
    "session_error",
    "Waiting for an account switch",
    describeDecision(proposal, { owner: false }) ?? PARKED,
    new Set([String(ownerId)]),
  );
}
