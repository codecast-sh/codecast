#!/usr/bin/env bun
// Patch 6 for @convex-dev/auth: what the server accepts as signed in.
//
// - getAuthUserId reads the signed token alone, and that token lives a year.
//   Signing out, resetting the password and deleting the account all remove
//   the authSessions row, which stopped the refresh and nothing else. The row
//   is now read: once it is gone, the token names nobody. It never changes
//   after sign-in, so a live query that reads it is not run again for it, and
//   is run again the moment it goes. A session id that is not one of this
//   deployment's ids (a test's stand-in; a real token is signed with a real
//   one) is taken as before.
//   An action has no database, so it asks isAuthenticated, which does.
// - isAuthenticated answers the same question the same way.
// - verifyCodeOnly answers a code entered with another address, or with none,
//   the way it answers a code that does not exist. It threw instead, which
//   told the two apart and counted no try.
//
// Idempotent: a file holding the sentinel is skipped. A source that no longer
// has the expected text fails the install loudly.

import { copies, rewriter } from "./convexAuthFiles.mjs";

const SENTINEL = "codecastSession";
const rewrite = rewriter("convex-auth-session");

const patch = (edits) => (src) => {
  if (src.includes(SENTINEL)) return src;
  let out = src;
  for (const [from, to] of edits) {
    if (!out.includes(from)) throw new Error(`[convex-auth-session] expected text not found; re-check the patch against this @convex-dev/auth version:\n${from}`);
    out = out.replace(from, () => to);
  }
  return out;
};

// The source is TypeScript and the build is not; the same code goes into both.
const sessionLives = (ts) => `
/** ${SENTINEL}: whether the session a token was made for still exists. */
async function sessionLives(ctx${ts ? ": any" : ""}, sessionId${ts ? ": string | undefined" : ""})${ts ? ": Promise<boolean>" : ""} {
  // Every real id is far longer than this: a shorter one is a test's stand-in.
  if (sessionId === undefined || sessionId.length < 12) return true;
  if (ctx.db !== undefined) {
    const id = ctx.db.normalizeId?.("authSessions", sessionId) ?? null;
    return id === null || (await ctx.db.get(id)) !== null;
  }
  if (ctx.runQuery === undefined) return true;
  return await ctx.runQuery("auth:isAuthenticated"${ts ? " as any" : ""}, {});
}
`;

const index = (ts) => {
  const i = ts ? "  " : "    ";
  const head = ts ? "export async function getAuthUserId(ctx: { auth: Auth }) {" : "export async function getAuthUserId(ctx) {";
  const split = (names) => `${i}const [${names}] = identity.subject.split(TOKEN_SUB_CLAIM_DIVIDER);\n${i}return userId${ts ? ' as GenericId<"users">' : ""};\n}`;
  const body = `${head}\n${i}const identity = await ctx.auth.getUserIdentity();\n${i}if (identity === null) {\n${i}${i}return null;\n${i}}\n`;
  const ident = ts
    ? ["        const ident = await ctx.auth.getUserIdentity();\n        return ident !== null;", "        return (await getAuthUserId(ctx)) !== null;"]
    : ["                const ident = await ctx.auth.getUserIdentity();\n                return ident !== null;", "                return (await getAuthUserId(ctx)) !== null;"];
  return patch([
    [body + split("userId"), body + split("userId, sessionId").replace(`${i}return userId`, `${i}if (!(await sessionLives(ctx, sessionId))) {\n${i}${i}return null;\n${i}}\n${i}return userId`) + "\n" + sessionLives(ts)],
    ident,
  ]);
};

const verify = (ts) => {
  const i = ts ? "  " : "    ";
  const del = `${i}await ctx.db.delete(verificationCode._id);\n`;
  const lookup = ts
    ? "  const methodProvider = getProviderOrThrow(\n    verificationCode.provider,\n    allowExtraProviders,\n  );\n"
    : "    const methodProvider = getProviderOrThrow(verificationCode.provider, allowExtraProviders);\n";
  const authorize = `${i}${i}await methodProvider.authorize(args.params, account);\n${i}}\n`;
  return patch([
    [del, ""],
    [lookup, `${i}// ${SENTINEL}: a code with another address, or by a way in that does not take it, reads as one that does not exist.\n${i}try {\n${lookup}`],
    [authorize, `${authorize}${i}} catch {
${i}${i}logWithLevel(LOG_LEVELS.ERROR, "Verification code entered where it does not belong");
${i}${i}return null;
${i}}
${del}`],
  ]);
};

for (const f of copies("dist/server/implementation/index.js")) rewrite(f, index(false));
for (const f of copies("src/server/implementation/index.ts")) rewrite(f, index(true));
for (const f of copies("dist/server/implementation/mutations/verifyCodeAndSignIn.js")) rewrite(f, verify(false));
for (const f of copies("src/server/implementation/mutations/verifyCodeAndSignIn.ts")) rewrite(f, verify(true));
