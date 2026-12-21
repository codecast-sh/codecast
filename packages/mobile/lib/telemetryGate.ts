// Whether this phone may report to PostHog and Sentry, decided once at boot
// from the server it talks to. The keys in .env.production belong to
// codecast.sh, so a phone on a self-hosted server must not use them: it
// reports only while its active server's Convex origin is codecast.sh's.
// A server switch reloads the app, so a later boot decides again.
//
// Fail closed: a server address that cannot be read or parsed, and a keychain
// that could not be read (the selection is then only a fallback), start nothing.
// So does a person who turned telemetry off (users.telemetry_opt_out, kept on
// this phone by lib/telemetryOptOut for the next cold start).
//
// No React Native import, so a unit test loads it alone. The host comes from a
// regex because `new URL` is a Hermes trap (see lib/convex.ts CONVEX_ORIGIN).

/** The one backend whose phones report with the keys the build carries. */
export const CODECAST_BACKEND_HOST = 'convex.codecast.sh';

// https only, no credentials (an "@" never matches), an optional port, then a
// path, query, fragment or the end.
const ORIGIN_SHAPE = /^https:\/\/([a-z0-9.-]+)(?::(\d{1,5}))?(?:[/?#]|$)/i;

/** The lowercase hostname of an https server address, or null for anything else. */
export function backendHostOf(convexUrl: unknown): string | null {
  if (typeof convexUrl !== 'string') return null;
  const match = ORIGIN_SHAPE.exec(convexUrl.trim());
  return match ? match[1].toLowerCase() : null;
}

export function phoneTelemetryAllowed(
  server: { convexUrl?: unknown; readFailed?: unknown } | null | undefined,
  optedOut: boolean = false,
): boolean {
  if (optedOut || !server || server.readFailed !== false) return false;
  return backendHostOf(server.convexUrl) === CODECAST_BACKEND_HOST;
}
