// Whether this build reports its own errors and replays to a codecast ingest
// door, decided from the backend the build talks to. The committed
// packages/web/codecast.json carries codecast.sh's ingest key, so a self-hosted
// build made from the same tree must not use it: it reports only when its
// Convex origin is codecast.sh's, or when someone sets
// VITE_CODECAST_INGEST_KEY on purpose (then to its own backend's door).
// "off" turns it off on any backend. Anything unreadable starts nothing.
// A leaf module (two imports, both leaves), so a unit test loads it alone.

import { convexSiteOf } from "@codecast/shared/contracts/convexSite";
import { ingestEndpoint } from "@codecast/shared/contracts/ingestEndpoint";

/** The one backend whose builds report with the committed codecast.json. */
export const CODECAST_BACKEND_HOST = "convex.codecast.sh";

export type SinkGate =
  | { start: false }
  | {
      start: true;
      /** The explicit key, when one was set; absent means codecast.json's own. */
      ingestKey?: string;
      /** The door to post to; absent means the package default (codecast.sh). */
      endpoint?: string;
    };

const OFF: SinkGate = { start: false };

function originOf(convexUrl: unknown): URL | null {
  if (typeof convexUrl !== "string") return null;
  try {
    const url = new URL(convexUrl.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * The sink decision for a build: its explicit VITE_CODECAST_INGEST_KEY and the
 * RAW VITE_CONVEX_URL. Pass the env value as it is, not lib/convexUrl's
 * getConvexUrl(), which swaps a malformed value for codecast.sh and so would
 * hide it from this gate. Unset (undefined) means codecast.sh, since its
 * production builds set nothing; any set value that is not an http(s) URL
 * starts nothing.
 */
export function codecastSinkGate(input: { explicitKey?: unknown; convexUrl?: unknown }): SinkGate {
  const explicit = typeof input.explicitKey === "string" ? input.explicitKey.trim() : "";
  if (explicit.toLowerCase() === "off") return OFF;
  const url = originOf(input.convexUrl === undefined ? `https://${CODECAST_BACKEND_HOST}` : input.convexUrl);
  if (!url) return OFF;
  const onCodecast = url.hostname.toLowerCase() === CODECAST_BACKEND_HOST;
  if (!explicit) return onCodecast ? { start: true } : OFF;
  // An explicit key reports to the door of the backend that issued it. On
  // codecast.sh that is the package default. HTTP actions answer on the
  // backend's site origin: a raw <name>.convex.cloud URL serves them on
  // <name>.convex.site, and a post to the cloud origin would 404 and be dropped.
  if (onCodecast) return { start: true, ingestKey: explicit };
  return { start: true, ingestKey: explicit, endpoint: ingestEndpoint(convexSiteOf(url.origin) ?? url.origin) };
}
