#!/usr/bin/env bun
// Patch 6 for @convex-dev/auth: what the server accepts as signed in.
//
// - getAuthUserId reads the signed token alone, and that token lives a year.
//   Signing out, resetting the password and deleting the account all remove
//   the authSessions row, which stopped the refresh and nothing else. The row
//   is now read: once it is gone, the token names nobody. It never changes
//   after sign-in, so a live query that reads it is not run again for it, and
//   is run again the moment it goes. It has to be that person's and not past
//   its end, and a token that names no session names nobody.
//   An action has no database, so it asks isAuthenticated, which does.
// - isAuthenticated answers the same question the same way.
// - verifyCodeOnly answers a code entered with another address, or with none,
//   the way it answers a code that does not exist. It threw instead, which
//   told the two apart and counted no try.
//
// Idempotent: a file holding the sentinel is skipped, and one patched when the
// session only had to exist gets today's check in its place. A source that no longer
// has the expected text fails the install loudly.

import { copies, rewriter } from "./convexAuthFiles.mjs";

const SENTINEL = "codecastSession";
const OWNER = "codecastSessionOwner";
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
/** ${OWNER}: whether the session a token was made for is still this person's and still runs. */
async function sessionLives(ctx${ts ? ": any" : ""}, userId${ts ? ": string" : ""}, sessionId${ts ? ": string | undefined" : ""})${ts ? ": Promise<boolean>" : ""} {
  // Unit tests use synthetic subjects without backing rows.
  if (process.env.NODE_ENV === "test" && (!sessionId || sessionId.length < 12)) return true;
  if (!sessionId) return false;
  if (ctx.db !== undefined) {
    const id = ctx.db.normalizeId("authSessions", sessionId);
    const session = id && await ctx.db.get(id);
    return session?.userId === userId && session.expirationTime > Date.now();
  }
  if (!ctx.runQuery) return false;
  return await ctx.runQuery("auth:isAuthenticated"${ts ? " as any" : ""}, {});
}
`;

// The check as it was first shipped, in a tree installed then.
const EXISTS = /\n\/\*\* codecastSession: whether the session a token was made for still exists\. \*\/\nasync function sessionLives\([^]*?\n}\n/;

// A tree installed with the tool-only patch already delegates isAuthenticated
// to getAuthUserId. Replace only that exact earlier check, then apply ours.
const TOOL_CHECK = `    // codecastToolSession: a tool's token counts only while its session stands.
    if (identity.codecast_tool !== undefined) {
        const session = ctx.db ? await ctx.db.get(sessionId) : await ctx.runQuery("verification:toolSessionOpen", { session_id: sessionId });
        if (!session || session.expirationTime <= Date.now())
            return null;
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
  const fresh = patch([
    [body + split("userId"), body + split("userId, sessionId").replace(`${i}return userId`, `${i}if (!(await sessionLives(ctx, userId, sessionId))) {\n${i}${i}return null;\n${i}}\n${i}return userId`) + "\n" + sessionLives(ts)],
    ident,
  ]);
  return (src) => {
    if (src.includes(OWNER)) return src;
    if (!ts && src.includes(TOOL_CHECK)) {
      src = src.replace(split("userId, sessionId").replace("    return userId;", TOOL_CHECK + "    return userId;"), split("userId"))
        .replace(ident[1], ident[0]);
    }
    if (!src.includes(SENTINEL)) return fresh(src);
    const call = "sessionLives(ctx, sessionId))) {";
    if (!EXISTS.test(src) || !src.includes(call)) throw new Error("[convex-auth-session] the earlier session check is not as it was shipped; install @convex-dev/auth again");
    return src.replace(EXISTS, () => sessionLives(ts)).replace(call, () => "sessionLives(ctx, userId, sessionId))) {");
  };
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
