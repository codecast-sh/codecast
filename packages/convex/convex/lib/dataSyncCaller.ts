// Who calls the shared data folders' functions (dataSync.ts, dataSyncPicks.ts).
import { ConvexError } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import type { Id } from "../_generated/dataModel";
import { deviceTokenCaller } from "../apiTokens";
import { HOLD_REASON_MAX, refuseRecordsMachine } from "./dataSyncHold";

/** signedIn: a browser, not a token. boundDeviceId: the machine the token's own row names. */
export interface Caller { userId: Id<"users">; signedIn: boolean; boundDeviceId?: string }

export async function requireCaller(ctx: any, apiToken: string | undefined): Promise<Caller> {
  const session = await getAuthUserId(ctx);
  const token = await deviceTokenCaller(ctx, apiToken);
  const userId = session ?? token?.userId;
  if (!userId) throw new Error("Authentication required");
  return { userId, signedIn: !!session, boundDeviceId: token?.boundDeviceId };
}

/** The caller of a function that moves files, or lists them: never a machine that is kept for its records. */
export async function requireMover(ctx: any, apiToken: string | undefined): Promise<Caller> {
  const caller = await requireCaller(ctx, apiToken);
  await refuseRecordsMachine(ctx, caller.userId, caller.boundDeviceId);
  return caller;
}

/** The reason on one line. A signed-in person may leave it out; a token may not. */
export function requireReason(caller: Caller, reason: string | undefined, ask: string): string | undefined {
  const line = reason?.replace(/\s+/g, " ").trim().slice(0, HOLD_REASON_MAX) || undefined;
  if (!caller.signedIn && !line) throw new ConvexError(`${ask}: a token needs a reason`);
  return line;
}
