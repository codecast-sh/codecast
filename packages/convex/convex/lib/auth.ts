// Centralized authentication layer for Convex functions.
//
// This is the canonical home for "who is the caller" checks. Two callers exist:
//   - Session-authed web functions resolve identity via `getAuthUserId(ctx)`.
//   - Token-authed CLI/daemon functions fall back to `verifyApiToken(ctx, token)`.
// `requireUserOrToken` unifies the two entry points into one shape.
//
// The helpers themselves were extracted into @platform/auth/convex; this module
// keeps the import path every caller in convex/ already uses.
import { accessError, getUserOrToken as platformGetUserOrToken } from "@platform/auth/convex";
import { recordApiTokenRejection } from "./apiTokenRejection";

export { accessError, forbidden, notFound, invalidScope, requireUser } from "@platform/auth/convex";
export type { AccessErrorCode } from "@platform/auth/convex";

// The platform helpers, plus one log line when the caller had no session and
// the token it presented was refused (apiTokenRejection.ts), so a refusal on
// any of these paths names whose token and why.
export async function getUserOrToken(...args: Parameters<typeof platformGetUserOrToken>): ReturnType<typeof platformGetUserOrToken> {
  const userId = await platformGetUserOrToken(...args);
  if (!userId && args[1]) await recordApiTokenRejection(args[0], args[1]);
  return userId;
}

export async function requireUserOrToken(...args: Parameters<typeof platformGetUserOrToken>) {
  const userId = await getUserOrToken(...args);
  if (!userId) throw accessError("UNAUTHENTICATED", "Unauthorized");
  return userId;
}
