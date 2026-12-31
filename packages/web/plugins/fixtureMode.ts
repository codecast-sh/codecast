import path from "node:path";
import type { Plugin } from "vite";
import { cliIdentity, webConvexUrl } from "./devSignIn";

/**
 * Fixture mode: the web app over the invented Acme world (lib/docsShots,
 * lib/acmeWorld), with no backend and no account. `cast dev --fixture` and
 * scripts/docs-shots-dev.sh both start it through scripts/fixture-server.ts,
 * which hands vite `fixtureEnv`. The plugin below then checks what vite really
 * resolved and stops the server when it could reach a real backend, finds a
 * signed-in `cast`, or would send usage and error reports. It never falls back
 * to a normal dev server.
 */

/** Resolves nowhere: `.invalid` is reserved for exactly that (RFC 2606). */
const NO_BACKEND = "https://shots.invalid";
/** Where docs-shots/published-pages.ts serves fixture pages (DOCS_SHOTS_PAGES_ORIGIN). */
const FIXTURE_PAGES = "http://127.0.0.1:3297/a";
/** Every key that lets a page report to a vendor or to codecast's own error sink. */
const REPORT_KEYS = ["VITE_POSTHOG_KEY", "VITE_SENTRY_DSN", "VITE_CODECAST_INGEST_KEY", "VITE_GOOGLE_ADS_SEND_TO"] as const;

type Env = Record<string, string | undefined>;

export const isFixtureMode = (env: Env): boolean => env.VITE_DOCS_SHOTS === "1";

/** `base` with fixture mode's settings over it. A shell variable beats the same line in .env.local, so an empty one clears it. */
export function fixtureEnv(base: Env, webDir: string): Env {
  return {
    ...base,
    // lib/docsShots/flag.ts takes the invented data in development only, and a shell can hold NODE_ENV=production.
    NODE_ENV: "development",
    VITE_DOCS_SHOTS: "1",
    VITE_CONVEX_URL: NO_BACKEND,
    CONVEX_SITE_URL: NO_BACKEND,
    ARTIFACT_EDGE_URL: FIXTURE_PAGES,
    ...Object.fromEntries(REPORT_KEYS.map((key) => [key, ""])),
    // A folder nobody signs in to; it need not exist.
    CODECAST_DIR: path.join(webDir, "node_modules", ".vite", "docs-shots", "no-cast"),
  };
}

/** Why a fixture server with this environment must not start, or null when it may. */
export function fixtureRefusal(env: Env & { DEV?: unknown }, signedIn: boolean): string | null {
  if (env.DEV !== true) return "it is not a development server (NODE_ENV or the mode says production), so the app would leave the invented data out";
  // The address the app will use: production in place of one that is unset or that it cannot read.
  const host = URL.parse(webConvexUrl(env.VITE_CONVEX_URL))?.hostname ?? "an unreadable address";
  if (!host.endsWith(".invalid")) return `it would reach a real backend (${host})`;
  if (signedIn) return "it finds a signed-in cast on this machine";
  const reports = REPORT_KEYS.filter((key) => env[key]);
  if (reports.length) return `it would send usage or error reports (${reports.join(", ")})`;
  return null;
}

export function fixtureModePlugin(signedIn: () => boolean = () => cliIdentity() !== null): Plugin {
  return {
    name: "codecast-fixture-mode",
    apply: "serve",
    configResolved(config) {
      if (!isFixtureMode(config.env)) return;
      const why = fixtureRefusal(config.env, signedIn());
      if (why) throw new Error(`Fixture mode did not start: ${why}. Start it with cast dev --fixture, which sets everything it needs.`);
    },
  };
}
