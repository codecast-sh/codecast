// One log line per refused api token: the reason, the device the caller
// presented, and the token row's owner and device when the row exists. Never
// the secret or its hash. The platform verifier answers only null, and a daemon
// whose token stopped working once ran at ~10k refused calls an hour with
// nothing in the logs saying whose it was or why. Called from apiTokens.ts
// (verifyApiToken) and lib/auth.ts (getUserOrToken / requireUserOrToken).
import { findTokenDoc, splitPresentedToken } from "@platform/auth/convex";

/** Why a presented token was refused. */
export type ApiTokenRejection = "not_found" | "expired" | "setup" | "device_mismatch";

/** The platform `verifyApiToken` rules, in its order, to name which one refused. Pure; exported for tests. */
export function classifyApiTokenRejection(
  tokenDoc: { expires_at?: number; name?: string; device_id?: string } | null,
  presentedDeviceId: string | undefined,
  now: number,
): ApiTokenRejection | null {
  if (!tokenDoc) return "not_found";
  if (tokenDoc.expires_at && tokenDoc.expires_at < now) return "expired";
  if (tokenDoc.name?.startsWith("setup-")) return "setup";
  if (tokenDoc.device_id && tokenDoc.device_id !== presentedDeviceId) return "device_mismatch";
  return null;
}

export async function recordApiTokenRejection(ctx: any, token: string): Promise<void> {
  try {
    const presentedDevice = splitPresentedToken(token).deviceId;
    const tokenDoc = await findTokenDoc(ctx, token);
    const reason = classifyApiTokenRejection(tokenDoc, presentedDevice, Date.now()) ?? "unknown";
    console.warn(
      `[auth] api token rejected ${JSON.stringify({
        reason,
        presented_device_id: presentedDevice ?? null,
        token_device_id: tokenDoc?.device_id ?? null,
        user_id: tokenDoc?.user_id ?? null,
        token_id: tokenDoc?._id ?? null,
        token_name: tokenDoc?.name ?? null,
      })}`,
    );
  } catch {
    // Diagnostics never change the answer: the caller still gets null.
  }
}
