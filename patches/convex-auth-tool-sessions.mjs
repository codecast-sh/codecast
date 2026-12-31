#!/usr/bin/env bun
// Patch 8: mark tool tokens and cap their lifetime at the session end.
// Patch 6 already checks the session, owner and expiry for every token.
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
