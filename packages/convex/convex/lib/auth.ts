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
import type { Id } from "../_generated/dataModel";
import type { mutation as rawMutation, QueryCtx } from "../_generated/server";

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

// A sign-in whose account no longer exists. Its token goes on verifying for up
// to a year, wherever the person was still signed in, so removing the account
// is not enough: a mutation that asks who is calling is told nobody
// (functions.ts, and the few modules on the raw builder), and the web and the
// phone, told the sign-in ended (accountEmail.signInEnded), go to the login
// page.
//
// The session row is read first. It is there for a live sign-in and is hardly
// ever written, so a live call never reads the user row, which every heartbeat
// writes, and gains no write conflicts from this.

/** What a token's subject holds: "<user id>|<session id>" (Convex Auth). */
const DIVIDER = "|";

export async function subjectEnded(db: Pick<QueryCtx["db"], "get" | "normalizeId">, subject: string): Promise<boolean> {
  const [userId, session] = subject.split(DIVIDER) as [Id<"users">, string | undefined];
  const sessionId = session ? db.normalizeId("authSessions", session) : null;
  // Not a sign-in this deployment opened, so there is nothing to call ended.
  if (!sessionId) return false;
  return (await db.get(sessionId)) === null && (await db.get(userId)) === null;
}

/** The mutation's ctx, with an ended sign-in read as signed out. */
export function withLiveSignIn<Ctx extends { db: any; auth?: any }>(ctx: Ctx): Ctx {
  const { auth, db } = ctx;
  if (!auth) return ctx;
  let live: Promise<any> | undefined;
  const read = async () => {
    const identity = await auth.getUserIdentity();
    return identity?.subject && (await subjectEnded(db, identity.subject)) ? null : identity;
  };
  return { ...ctx, auth: { ...auth, getUserIdentity: () => (live ??= read()) } };
}

/** The raw mutation builder, for a module that does not use ./functions. */
export function liveSignInMutation(raw: typeof rawMutation): typeof rawMutation {
  return ((def: any) => raw(typeof def === "function"
    ? (ctx: any, args: any) => def(withLiveSignIn(ctx), args)
    : { ...def, handler: (ctx: any, args: any) => def.handler(withLiveSignIn(ctx), args) })) as typeof rawMutation;
}
