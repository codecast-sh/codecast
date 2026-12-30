#!/usr/bin/env bun
// Patch 6 for @convex-dev/auth: a tool's session ends for the tokens it already
// handed out, too (ct-119227).
//
// The library signs every access token for `jwt.durationMs` (a year here) and
// getAuthUserId reads only the token's subject, so a session row that expired
// or was deleted stopped refreshes and nothing else. That is right for people's
// sign-ins and wrong for the sessions a tool signs in with
// (packages/convex/convex/lib/toolSessions.ts), which carry `made_by`:
//
// - sessions.js, tokens.js: the token of such a session ends when the session
//   does, however late it was refreshed, and carries the claim `codecast_tool`.
// - index.js: getAuthUserId answers a token with that claim only while its
//   session row stands and is not over. A query so reads the row, and an open
//   page's subscriptions lose access as the row goes. An action has no
//   database and asks verification:toolSessionOpen. isAuthenticated follows.
//
// A token without the claim is read exactly as before, with no extra read.
//
// Idempotent: a file holding the sentinel is skipped. A source without the
// expected text fails the install, rather than leave tool sessions open.

import { copies, rewriter } from "./convexAuthFiles.mjs";

const SENTINEL = "codecastToolSession";
const rewrite = rewriter("convex-auth-tool-sessions");

const EDITS = {
  "dist/server/implementation/sessions.js": [
    [
      `        token: await generateToken(ids, config),`,
      `        token: await generateToken(ids, config, await ctx.db.get(args.sessionId)), // ${SENTINEL}: its mark and end`,
    ],
  ],
  "dist/server/implementation/tokens.js": [
    [`export async function generateToken(args, config) {`, `export async function generateToken(args, config, session) {`],
    [
      `    const expirationTime = new Date(Date.now() + (config.jwt?.durationMs ?? DEFAULT_JWT_DURATION_MS));`,
      `    const ends = Date.now() + (config.jwt?.durationMs ?? DEFAULT_JWT_DURATION_MS);
    // ${SENTINEL}: the token of a tool's session never outlives the session.
    const tool = session?.made_by;
    const expirationTime = new Date(tool ? Math.min(ends, session.expirationTime) : ends);`,
    ],
    [
      `        sub: args.userId + TOKEN_SUB_CLAIM_DIVIDER + args.sessionId,`,
      `        sub: args.userId + TOKEN_SUB_CLAIM_DIVIDER + args.sessionId,
        ...(tool ? { codecast_tool: tool.kind } : {}),`,
    ],
  ],
  "dist/server/implementation/index.js": [
    [
      `                const ident = await ctx.auth.getUserIdentity();
                return ident !== null;`,
      `                return (await getAuthUserId(ctx)) !== null;`,
    ],
    [
      `    const [userId] = identity.subject.split(TOKEN_SUB_CLAIM_DIVIDER);
    return userId;
}
/**
 * Use this function from a`,
      `    const [userId, sessionId] = identity.subject.split(TOKEN_SUB_CLAIM_DIVIDER);
    // ${SENTINEL}: a tool's token counts only while its session stands.
    if (identity.codecast_tool !== undefined) {
        const session = ctx.db ? await ctx.db.get(sessionId) : await ctx.runQuery("verification:toolSessionOpen", { session_id: sessionId });
        if (!session || session.expirationTime <= Date.now())
            return null;
    }
    return userId;
}
/**
 * Use this function from a`,
    ],
  ],
};

for (const [rel, edits] of Object.entries(EDITS)) {
  for (const file of copies(rel)) {
    rewrite(file, (src) => {
      if (src.includes(SENTINEL)) return src;
      return edits.reduce((out, [from, to]) => {
        if (out.split(from).length !== 2) {
          throw new Error(`[convex-auth-tool-sessions] ${file}: expected text not found once; re-check the patch against this @convex-dev/auth version:\n${from}`);
        }
        return out.replace(from, () => to);
      }, src);
    });
  }
}
