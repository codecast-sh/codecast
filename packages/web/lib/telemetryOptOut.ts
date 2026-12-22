// The browser's own memory of "turn off telemetry" and the privacy signals it
// sends. A leaf (no store, no React), so lib/analytics.ts reads it before the
// vendors start and a unit test loads it alone.
//
// The flag itself lives on the user row (users.telemetry_opt_out, the server's
// source of truth). This copy exists for the first load: PostHog, Sentry and
// codecast's own sink start before the user row has arrived, and before
// sign-in there is no row at all. Signing out does not clear it: it is the
// person's choice for this device until a signed-in user says otherwise.

export const TELEMETRY_OPT_OUT_KEY = "codecast.telemetry-opt-out";

/** Whether this browser remembers the person turned telemetry off. */
export function readTelemetryOptOutMarker(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(TELEMETRY_OPT_OUT_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeTelemetryOptOutMarker(on: boolean) {
  try {
    if (on) localStorage.setItem(TELEMETRY_OPT_OUT_KEY, "1");
    else localStorage.removeItem(TELEMETRY_OPT_OUT_KEY);
  } catch {}
}

/**
 * Do Not Track in every spelling a browser uses: navigator.doNotTrack, the old
 * Internet Explorer msDoNotTrack and window.doNotTrack. The same three reads
 * @platform/analytics/web-runtime makes for PostHog, so a browser that opts out
 * of one opts out of all.
 */
export function browserDoNotTrack(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { msDoNotTrack?: string };
  const win = typeof window !== "undefined" ? (window as Window & { doNotTrack?: string }) : undefined;
  return nav.doNotTrack === "1" || nav.msDoNotTrack === "1" || win?.doNotTrack === "1";
}

/**
 * Do Not Track or Global Privacy Control (navigator.globalPrivacyControl ===
 * true): the browser asks not to be measured. Read on each call, so a test can
 * set either one.
 */
export function browserPrivacySignal(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  return browserDoNotTrack() || nav.globalPrivacyControl === true;
}
