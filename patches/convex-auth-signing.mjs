#!/usr/bin/env bun
// Patch 7 for @convex-dev/auth: leave the signing to the key service.
//
// The library signs each token inside its `store` mutation, with a private key
// read from the environment. A mutation cannot call the key service, so with
// SIGN_IN_KEY_SOURCE=kms the library makes the session and the refresh token
// and returns an empty token, and the action signs it (convex/auth.ts,
// convex/lib/signInTokens.ts). Unset, the library signs as before.
//
// Without this patch and without JWT_PRIVATE_KEY, signing in fails and says
// which setting is missing.
//
// Idempotent: a file holding the sentinel is skipped. A source that no longer
// has the expected text fails the install loudly.

import { copies, rewriter } from "./convexAuthFiles.mjs";

const SENTINEL = "codecastSigning";
const rewrite = rewriter("convex-auth-signing");

const patch = (indent) => (src) => {
  if (src.includes(SENTINEL)) return src;
  const line = `${indent}const privateKey = await importPKCS8(`;
  if (!src.includes(line)) throw new Error(`[convex-auth-signing] expected text not found; re-check the patch against this @convex-dev/auth version:\n${line}`);
  return src.replace(line, () => `${indent}// ${SENTINEL}: the action signs with the key service.\n${indent}if (process.env.SIGN_IN_KEY_SOURCE === "kms") return "";\n${line}`);
};

for (const f of copies("dist/server/implementation/tokens.js")) rewrite(f, patch("    "));
for (const f of copies("src/server/implementation/tokens.ts")) rewrite(f, patch("  "));
