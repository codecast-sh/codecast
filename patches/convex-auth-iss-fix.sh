#!/bin/bash
# Local patches for @convex-dev/auth, applied on postinstall to every copy
# (root and per-package node_modules, direct and bun-cached). Independent fixes
# live here:
#
#   1. iss-fix  — OAuth callback "unexpected iss response parameter" (RFC 9207)
#   2. reuse-window — widen refresh-token reuse window 10s -> 30 days
#   3. ios-oauth — Chrome iOS GitHub sign-in (see convex-auth-ios-oauth.mjs)
#   4. refresh-keep — a failed refresh keeps the refresh token (see convex-auth-refresh-keep.mjs)
#   5. refresh-signout — no refresh token signs the library out too (see convex-auth-refresh.mjs)
#   6. session — a sign-in ends with its session (see convex-auth-session.mjs)
#   7. signing — tokens are signed by the key service (see convex-auth-signing.mjs)
#   8. tool sessions — mark and cap tokens for tools
#
# ---------------------------------------------------------------------------
# Patch 1: OAuth callback "unexpected iss (issuer) response parameter value"
#
# Root cause: GitHub rolled out RFC 9207 (Authorization Server Issuer
# Identification) on ~2026-04-08, adding an `iss` parameter to OAuth
# authorization responses. The value is "https://github.com/login/oauth".
#
# @convex-dev/auth sets a dummy issuer ("theremustbeastringhere.dev") for
# non-OIDC providers, so oauth4webapi v3's validateAuthResponse() always
# rejects the iss mismatch. The error is silently caught in the callback
# handler, which redirects without a code — breaking sign-in.
#
# Fix: Strip the `iss` param from callback query params before validation.
# This is safe because iss validation only matters for multi-AS deployments
# (RFC 9207 mix-up attack mitigation), which doesn't apply here.
#
# Tracking:
#   - https://github.com/langfuse/langfuse/issues/13091 (same bug in Langfuse)
#   - https://datatracker.ietf.org/doc/html/rfc9207
#
# Remove this script once @convex-dev/auth ships a proper fix.

set -euo pipefail

# Every copy of the package in the tree is patched, each file replaced rather than written into (convexAuthFiles.mjs).
# With nothing installed (a fresh checkout mid-install) there is nothing to patch. Patches 1 and 2 are rewritten by
# convex-auth-server.mjs; all of them are idempotent.

# ---------------------------------------------------------------------------
# Patch 2: widen the refresh-token reuse window from 10s to 30 days.
#
# Root cause of recurring web logouts: the Convex client force-refreshes (and
# thus ROTATES) the refresh token on every websocket reconnect. With a flaky
# self-hosted backend (frequent reconnects) and many open tabs, a tab can
# present a refresh token that has fallen 2+ rotations behind. Convex Auth only
# tolerates re-presenting a rotated token for REFRESH_TOKEN_REUSE_WINDOW_MS
# (hardcoded 10s); past that it treats it as reuse/theft and invalidates the
# ENTIRE session subtree -> the next refresh returns null -> the user is logged
# out. We measured 328 sessions for one user, a new one every 1-3 days.
#
# Widening the window to 30 days makes a stale token get re-issued instead of
# killing the session, which absorbs reconnect storms, laptop sleeps, and
# multi-tab races. Tradeoff: a stolen+rotated refresh token stays replayable for
# up to 30 days (acceptable for this self-hosted personal/team deployment).
#
# The constant is hardcoded and not configurable via the auth config, so we
# rewrite it. Remove if @convex-dev/auth ever exposes this as a config.

bun "$(dirname "$0")/convex-auth-server.mjs"

# ---------------------------------------------------------------------------
# Patch 7: with SIGN_IN_KEY_SOURCE=kms the library leaves the token unsigned
# and the action signs it. The rewrite lives in convex-auth-signing.mjs.

bun "$(dirname "$0")/convex-auth-signing.mjs"

# ---------------------------------------------------------------------------
# Patch 3: Chrome iOS GitHub OAuth.
#
# Convex Auth sets PKCE/state/redirectTo as Partitioned SameSite=None cookies
# on a 302 bounce through CONVEX_SITE_URL. Chrome iOS WKWebView drops those
# cookies (it rejects Partitioned, and it often ignores Set-Cookie on a 302
# that immediately leaves the origin). The callback then fails silently and
# redirects to SITE_URL — the marketing homepage. Safari keeps the cookies,
# which is why the same button works there.
#
# The rewrite lives in convex-auth-ios-oauth.mjs (multi-line, idempotent).

bun "$(dirname "$0")/convex-auth-ios-oauth.mjs"

# ---------------------------------------------------------------------------
# Patch 4: a refresh that fails in transit keeps the refresh token.
#
# The client removed the stored refresh token before calling auth:signIn, so a
# Convex ExpiredInQueue overload (2026-11-10, ct-91563) deleted it in every
# window and the next expiry signed people out. The rewrite lives in
# convex-auth-refresh-keep.mjs (multi-line, idempotent).

bun "$(dirname "$0")/convex-auth-refresh-keep.mjs"

# ---------------------------------------------------------------------------
# Patch 5: with no refresh token left, Convex signs the socket out but the
# library still reports isAuthenticated, so the next sign-in never reaches
# Convex (stuck on the login screen until the app is killed). The rewrite
# lives in convex-auth-refresh.mjs and runs after patch 4.

bun "$(dirname "$0")/convex-auth-refresh.mjs"

# ---------------------------------------------------------------------------
# Patch 6: a token whose session was removed names nobody, and an emailed code
# is judged the same whatever address it comes with. The rewrite lives in
# convex-auth-session.mjs.

bun "$(dirname "$0")/convex-auth-session.mjs"

# Patch 8: the session check above covers tools too.
bun "$(dirname "$0")/convex-auth-tool-sessions.mjs"
