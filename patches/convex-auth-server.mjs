#!/usr/bin/env bun
// Patches 1 and 2 for @convex-dev/auth, the one-line ones in its server code. Why each exists: convex-auth-iss-fix.sh.

import { copies, rewriter } from "./convexAuthFiles.mjs";

/** Patch 1: the callback drops `iss` before it validates the response. */
const dropIss = (src) =>
  src.includes('delete("iss")')
    ? src
    : src.replace(/^(.*?)new URLSearchParams\(params\),/gm, '$1(() => { const p = new URLSearchParams(params); p.delete("iss"); return p; })(),');

/** Patch 2: a refresh token may be used again for 30 days instead of 10 seconds. */
const widenReuse = (src) =>
  src.replace(
    /REFRESH_TOKEN_REUSE_WINDOW_MS = 10 \* 1000;.*/g,
    "REFRESH_TOKEN_REUSE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000; // codecast: widened from 10s to 30 days (reconnect-churn logout fix)",
  );

for (const f of ["src/server/oauth/callback.ts", "dist/server/oauth/callback.js"].flatMap(copies)) rewriter("convex-auth-iss-fix")(f, dropIss);
for (const f of ["src/server/implementation/refreshTokens.ts", "dist/server/implementation/refreshTokens.js"].flatMap(copies)) rewriter("convex-auth-reuse-window")(f, widenReuse);
