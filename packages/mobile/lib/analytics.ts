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
import { initAnalytics as initPlatformAnalytics, posthog, resetUser as resetPlatformUser, Sentry } from "@platform/analytics/native";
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
  // null while the teams list is empty or not fed yet: unknown is not "not regulated".
  const regulatedNow = teamsHoldRegulatedData(useInboxStore.getState().teams as any);
  const regulated = regulatedNow === true;
  quiet = regulated || optedOut;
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
  // out opts back in. Its storage loads asynchronously, so only once it has.
  // The watcher answers at once when teams are known and again when they
  // arrive (at first mount they usually have not), and clearToReport()
  // re-checks everything before lifting.
  watchRegulatedData((on) => {
    if (on) shutDown();
    else if (reports) void liftStoredOptOut();
  });
  watchTelemetryOptOut((on) => {
    writeTelemetryOptOutMarker(on);
    if (on) shutDown();
  });
}

/** Whether this phone is quiet: regulated data, or the person's opt-out. Only ever turns on within a run. */
let quiet = false;

/** Whether everything codecast knows now says PostHog may report: known teams, none regulated, no opt-out. */
function clearToReport(): boolean {
  const state = useInboxStore.getState();
  if (quiet || readTelemetryOptOutMarker()) return false;
  if ((state.currentUser as { telemetry_opt_out?: boolean } | null | undefined)?.telemetry_opt_out === true) return false;
  return teamsHoldRegulatedData(state.teams as any) === false;
}

async function liftStoredOptOut() {
  try {
    const client = posthog;
    if (!client) return;
    // Before this resolves `optedOut` reads false whatever is stored, and the
    // stored opt-out would load after a skipped optIn and stay.
    await client.ready();
    // Re-read: the person or a team policy may have gone quiet while it loaded.
    if (!client.optedOut || !clearToReport()) return;
    await client.optIn();
  } catch {}
}

/** Run a PostHog call and drop its failure, sync or async. */
function settle(call: () => unknown) {
  try { void Promise.resolve(call()).catch(() => {}); } catch {}
}

function shutDown() {
  quiet = true;
  settle(() => posthog?.optOut());
  // optOut() sets a flag in JS only: an iOS replay already recording keeps going until relaunch.
  settle(() => posthog?.stopSessionRecording?.());
  try { void (Sentry as any)?.close?.(); } catch {}
}

/**
 * Sign-out. posthog.reset() clears PostHog's stored opt-out, and the phone does
 * not restart, so screen events would resume until the next launch: while quiet
 * the opt-out goes back on right after the reset.
 */
export function resetUser() {
  resetPlatformUser();
  if (quiet) settle(() => posthog?.optOut());
}

// posthog is a live binding: the package assigns it inside initAnalytics, and
// `export ... from` keeps re-exported bindings live, so a consumer reading it
// after init sees the client rather than null.
export {
  captureError,
  identifyUser,
  posthog,
  Sentry,
  track,
  trackScreen,
  wrapRoot,
} from "@platform/analytics/native";
