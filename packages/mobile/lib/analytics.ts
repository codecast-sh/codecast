// Codecast's mobile analytics surface. The PostHog and Sentry wiring was
// extracted into @platform/analytics/native; codecast's Expo env values and its
// "mobile" platform label are what stay here. Every consumer (app/_layout.tsx)
// keeps importing from this module.
//
// The package keeps the lazy requires this file was built around: Sentry and
// PostHog are NATIVE modules, and an OTA ships JS only, so it can land on a
// binary built before those deps existed (the 1.0.2 App Store build predates
// them). A static import would resolve the native module at module eval and
// throw "Cannot find native module", crashing the app on every launch before
// expo-updates can mark it launched — which auto-rolls the update back. Absent
// native modules degrade to no-ops instead; telemetry resumes once users get a
// build that bundles them.
import { Platform } from "react-native";
import { initAnalytics as initPlatformAnalytics, posthog, Sentry } from "@platform/analytics/native";
import { CODECAST_EVENTS, POSTHOG_REPLAY_SAMPLE_RATE } from "@codecast/shared/analytics";
import { MOBILE_EVENTS } from "./mobileEvents";
import { teamsHoldRegulatedData } from "@codecast/shared/contracts";
import { useInboxStore } from "@codecast/web/store/inboxStore";
import { watchRegulatedData } from "@codecast/web/lib/regulatedData";
import { BOOT_SERVER } from "./serverConfig";
import { phoneTelemetryAllowed } from "./telemetryGate";
import { readTelemetryOptOutMarker, writeTelemetryOptOutMarker } from "./telemetryOptOut";
import { watchTelemetryOptOut } from "@codecast/web/lib/telemetryOptOutWatch";

// Regulated health data (HIPAA), as on web (packages/web/lib/analytics.ts): a
// person in a team whose policy sets regulated_data sends PostHog and Sentry
// nothing. The teams list is persisted, so a returning launch knows before
// init; one that learns it later shuts both down on the spot.
//
// The build's PostHog and Sentry keys are codecast.sh's own: they are used only
// while the active server is codecast.sh (lib/telemetryGate), decided here once
// at boot. Elsewhere init still runs, so held calls drain, but with no keys
// nothing starts.
//
// A person's own opt-out (users.telemetry_opt_out) closes the same gate. The
// phone keeps a copy for the next cold start (lib/telemetryOptOut), written
// whenever the user row is known, and a person who turns it on mid-session
// stops both on the spot.
export function initAnalytics() {
  const optedOut = readTelemetryOptOutMarker();
  const reports = phoneTelemetryAllowed(BOOT_SERVER, optedOut);
  const regulated = teamsHoldRegulatedData(useInboxStore.getState().teams as any) === true;
  initPlatformAnalytics({
    optedOut: regulated || optedOut || undefined,
    // Same catalog and same per-session cap as web and Convex (ct-49565), so a
    // funnel that spans surfaces cannot disagree with itself about property
    // names. Mobile sends screens today; a named event added here is checked.
    // The shared catalog plus the events only the phone sends.
    catalog: { ...CODECAST_EVENTS, ...MOBILE_EVENTS },
    posthogKey: reports ? process.env.EXPO_PUBLIC_POSTHOG_KEY : undefined,
    posthogHost: process.env.EXPO_PUBLIC_POSTHOG_HOST,
    sentryDsn: regulated || !reports ? undefined : process.env.EXPO_PUBLIC_SENTRY_DSN,
    environment: __DEV__ ? "development" : "production",
    platform: "mobile",
    appName: "codecast",
    // Replay walks the view tree on the JS thread (and masks every text
    // input); for everyone it froze taps for seconds, so only a sample records.
    // Android records nothing: its screenshots and logcat capture sit on the
    // Java heap, which stops at 256 MB on a Daylight tablet and ran out mid-sync.
    // iOS keeps its sample.
    sessionReplaySampleRate: Platform.OS === "android" ? 0 : POSTHOG_REPLAY_SAMPLE_RATE,
  });
  // PostHog keeps an opt-out in its own storage, and the only ones codecast
  // writes are the two below, so a phone that is neither regulated nor opted
  // out opts back in.
  if (reports && !regulated) {
    try { if ((posthog as any)?.optedOut) void posthog?.optIn(); } catch {}
  }
  watchRegulatedData((on) => {
    if (on) shutDown();
  });
  watchTelemetryOptOut((on) => {
    writeTelemetryOptOutMarker(on);
    if (on) shutDown();
  });
}

function shutDown() {
  try { void posthog?.optOut(); } catch {}
  try { void (Sentry as any)?.close?.(); } catch {}
}

// posthog is a live binding: the package assigns it inside initAnalytics, and
// `export ... from` keeps re-exported bindings live, so a consumer reading it
// after init sees the client rather than null.
export {
  captureError,
  identifyUser,
  posthog,
  resetUser,
  Sentry,
  track,
  trackScreen,
  wrapRoot,
} from "@platform/analytics/native";
