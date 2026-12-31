import { v } from "convex/values";
import { createServerAnalytics } from "@platform/analytics/server";
import { CODECAST_EVENTS, TELEMETRY_DISABLED_VAR } from "@codecast/shared/analytics";
import { internal } from "./_generated/api";
import { internalAction, internalQuery } from "./_generated/server";
import { optedOutAmong } from "./lib/telemetryOptOut";

// Server-side PostHog capture for funnel steps that happen off-browser (CLI
// auth, daemon connect, first synced session). Same project as the web/mobile
// clients; phc_ keys are publishable, and the web bundle already ships this one.
// distinct_id must be the Convex users _id string — the web client identifies
// with user._id, so server and client events merge into one PostHog person.
//
// The payload building and the never-throw send live in @platform/analytics
// (extracted from this file); the key, the host, the "convex" source label and
// the event catalog are codecast's configuration.
//
// The key comes from the deployment environment, read the way every other
// Convex secret is (ct-49565). It used to be a literal in this file, which put
// a rotation behind a code deploy and made the value diverge from the one
// Railway bakes into the web bundle. Unset means no analytics object at all,
// so `capture` degrades to a no-op instead of posting to a bogus project.
const POSTHOG_KEY = process.env.POSTHOG_KEY || process.env.VITE_POSTHOG_KEY;
const POSTHOG_HOST = process.env.POSTHOG_HOST || "https://us.i.posthog.com";

const analytics = POSTHOG_KEY
  ? createServerAnalytics({
      posthogKey: POSTHOG_KEY,
      posthogHost: POSTHOG_HOST,
      source: "convex",
      // Drops any event the catalog does not describe, and stops after 1000
      // events so a scheduler loop cannot flood the project.
      catalog: CODECAST_EVENTS,
      // A deployment somebody runs themselves has no user agent to carry Do Not
      // Track, so DO_NOT_TRACK and this variable are how they say no. The
      // package consults no environment unless it is handed one.
      env: process.env,
      optOutVars: [TELEMETRY_DISABLED_VAR],
      // A send that gets no answer ends, so it never keeps its action's slot.
      fetch: ((url: any, init: any) => fetch(url, { ...init, signal: AbortSignal.timeout(15_000) })) as typeof fetch,
    })
  : null;

if (!analytics) {
  // A deployment missing the variable would otherwise look identical to one
  // where nobody happens to be authing: silent, green, and reporting nothing.
  console.warn("[analytics] POSTHOG_KEY is unset on this deployment — Convex funnel events go nowhere");
}

/** Whether the person behind a distinct id opted out of telemetry (users.telemetry_opt_out). An id that is no user's stays in. */
export const distinctIdOptedOut = internalQuery({
  args: { distinctId: v.string() },
  handler: async (ctx, args): Promise<boolean> => (await optedOutAmong(ctx, [args.distinctId])).size > 0,
});

type CaptureArgs = { event: string; distinctId: string; properties?: unknown };

/**
 * The one chokepoint of every funnel event: a person who opted out of telemetry is skipped here, so no caller
 * checks. `send` is the analytics object's capture, absent when this deployment has no key.
 */
export async function captureUnlessOptedOut(
  ctx: { runQuery: (ref: typeof internal.analytics.distinctIdOptedOut, args: { distinctId: string }) => Promise<boolean> },
  args: CaptureArgs,
  send: ((event: string, distinctId: string, properties?: Record<string, unknown>) => Promise<void>) | undefined,
): Promise<boolean> {
  if (!send || (await ctx.runQuery(internal.analytics.distinctIdOptedOut, { distinctId: args.distinctId }))) return false;
  // capture swallows its own failures — analytics must never surface errors
  // to product flows.
  await send(args.event, args.distinctId, args.properties as Record<string, unknown> | undefined);
  return true;
}

/** An event about the backend itself, tied to no person. Called from the action that measured it, never scheduled. */
export async function captureServerEvent(event: string, properties: Record<string, unknown>): Promise<void> {
  await analytics?.capturePersonless(event, properties);
}

// Fire-and-forget: callers schedule this via ctx.scheduler.runAfter(0, ...) so
// a PostHog outage can never slow down or fail the mutation that emitted it.
export const capture = internalAction({
  args: {
    event: v.string(),
    distinctId: v.string(),
    properties: v.optional(v.any()),
  },
  handler: async (ctx, args): Promise<void> => {
    await captureUnlessOptedOut(ctx, args, analytics?.capture);
  },
});
