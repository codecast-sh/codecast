import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

// The person's telemetry opt-out (users.telemetry_opt_out), Do Not Track and Global Privacy
// Control all ride the one off path of lib/analytics.ts. The real web-runtime runs here with
// the vendor SDKs and the replay recorder replaced by recorders, and fetch by a spy: what
// each case asserts is what would have left the browser.
process.env.VITE_POSTHOG_KEY = "phc_test_key";
process.env.VITE_POSTHOG_HOST = "https://ph.test";
process.env.VITE_SENTRY_DSN = "https://dsn@sentry.test/1";
delete process.env.DEV;
delete process.env.VITE_CODECAST_INGEST_KEY;
delete process.env.VITE_CONVEX_URL;

const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
// startReplayOnError needs a window to exist; the recorder itself is replaced below.
const hadWindow = "window" in globalThis;
if (!hadWindow) (globalThis as any).window = globalThis;

const calls = { phInit: 0, phOptOut: 0, phOptIn: 0, phReset: 0, phSent: 0, phStopRecording: 0, sentryInit: 0, sentryClose: 0, replayStarts: 0, recorderStops: 0 };
// The vendor's opt-out is state, as in the real posthog-js: reset() (sign out) clears it, and a
// capture while it is clear is sent. A stub with an empty reset() cannot show that.
const ph = { optedOut: false };
mock.module("posthog-js/dist/module.slim.js", () => ({
  default: {
    init: () => void calls.phInit++,
    register() {},
    identify() {},
    reset: () => {
      calls.phReset++;
      ph.optedOut = false;
    },
    capture: () => {
      if (!ph.optedOut) calls.phSent++;
    },
    opt_out_capturing: () => {
      calls.phOptOut++;
      ph.optedOut = true;
    },
    opt_in_capturing: () => {
      calls.phOptIn++;
      ph.optedOut = false;
    },
    stopSessionRecording: () => void calls.phStopRecording++,
    has_opted_out_capturing: () => ph.optedOut,
    get __loaded() {
      return calls.phInit > 0;
    },
  },
}));
mock.module("posthog-js/dist/extension-bundles.js", () => ({ AnalyticsExtensions: {}, SessionReplayExtensions: {} }));
mock.module("@sentry/react", () => ({
  init: () => void calls.sentryInit++,
  close: () => void calls.sentryClose++,
  setUser() {},
  captureException() {},
}));
mock.module("@platform/analytics/replay", () => ({
  startReplay: () => {
    calls.replayStarts++;
    return { stop: () => void calls.recorderStops++, keep() {}, mark() {} };
  },
}));
mock.module("../errorToast", () => ({ showErrorToast() {} }));

const fetched: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: unknown) => {
  fetched.push(String(url));
  return new Response("{}", { status: 200 });
}) as typeof fetch;

const analytics = await import("../analytics");
const runtime = await import("@platform/analytics/web-runtime");
const { TELEMETRY_OPT_OUT_KEY } = await import("../telemetryOptOut");

const nav = globalThis.navigator as Navigator & { globalPrivacyControl?: boolean };
function setSignals(signals: { dnt?: string | null; gpc?: boolean }) {
  Object.defineProperty(nav, "doNotTrack", { value: signals.dnt ?? null, configurable: true });
  Object.defineProperty(nav, "globalPrivacyControl", { value: signals.gpc, configurable: true });
}

/** Boot as a fresh page load: what localStorage and the navigator hold now decides. */
async function load() {
  analytics._resetAnalyticsForTests();
  await analytics.initAnalytics();
  // The replay recorder loads on its own chunk after init.
  await new Promise((r) => setTimeout(r, 0));
  return runtime.getCodecastSink();
}

beforeEach(() => {
  store.clear();
  fetched.length = 0;
  Object.assign(calls, { phInit: 0, phOptOut: 0, phOptIn: 0, phReset: 0, phSent: 0, phStopRecording: 0, sentryInit: 0, sentryClose: 0, replayStarts: 0, recorderStops: 0 });
  ph.optedOut = false;
  runtime._resetRuntimeForTests();
  setSignals({});
});

afterEach(() => runtime._resetRuntimeForTests());

describe("a browser nothing asks to be quiet", () => {
  test("starts PostHog, Sentry, codecast's sink and the replay recorder (so the cases below prove something)", async () => {
    const sink = await load();
    expect(calls.phInit).toBe(1);
    expect(calls.sentryInit).toBe(1);
    expect(sink).not.toBeNull();
    expect(calls.replayStarts).toBe(1);
  });
});

describe("the first load with the opt-out remembered on this device", () => {
  test("starts no PostHog, no Sentry, no sink, no recorder, and sends nothing to ingest", async () => {
    store.set(TELEMETRY_OPT_OUT_KEY, "1");
    const sink = await load();
    expect(calls.phInit).toBe(0);
    expect(calls.sentryInit).toBe(0);
    expect(sink).toBeNull();
    expect(calls.replayStarts).toBe(0);
    analytics.captureError(new Error("boom"));
    expect(fetched).toEqual([]);
  });

  test("signing out does not clear it: the copy is only changed by a signed-in user", async () => {
    store.set(TELEMETRY_OPT_OUT_KEY, "1");
    await load();
    analytics.resetUser();
    expect(store.get(TELEMETRY_OPT_OUT_KEY)).toBe("1");
  });
});

describe("Do Not Track and Global Privacy Control", () => {
  test("Do Not Track stops Sentry, the sink and the recorder, as it already stopped PostHog", async () => {
    setSignals({ dnt: "1" });
    const sink = await load();
    expect(calls.phInit).toBe(0);
    expect(calls.sentryInit).toBe(0);
    expect(sink).toBeNull();
    expect(calls.replayStarts).toBe(0);
  });

  test("Global Privacy Control stops PostHog, Sentry, the sink and the recorder", async () => {
    setSignals({ gpc: true });
    const sink = await load();
    expect(calls.phInit).toBe(0);
    expect(calls.sentryInit).toBe(0);
    expect(sink).toBeNull();
    expect(calls.replayStarts).toBe(0);
  });

  test("a signal that is off (Do Not Track 0, control false) changes nothing", async () => {
    setSignals({ dnt: "0", gpc: false });
    const sink = await load();
    expect(calls.phInit).toBe(1);
    expect(calls.sentryInit).toBe(1);
    expect(sink).not.toBeNull();
  });
});

describe("turning it on in a running page", () => {
  test("remembers it for the next load, stops the vendors, the recorder and the sink", async () => {
    const sink = await load();
    expect(sink).not.toBeNull();
    analytics.setTelemetryOptOut(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(store.get(TELEMETRY_OPT_OUT_KEY)).toBe("1");
    expect(calls.phOptOut).toBe(1);
    expect(calls.phStopRecording).toBe(1);
    expect(calls.sentryClose).toBe(1);
    expect(calls.recorderStops).toBe(1);
    expect(sink!.pending).toBe(0);
    sink!.captureError(new Error("after"));
    await sink!.flush();
    expect(fetched).toEqual([]);
  });

  test("turning it off forgets the copy, and regulated data alone leaves the sink running", async () => {
    store.set(TELEMETRY_OPT_OUT_KEY, "1");
    analytics._resetAnalyticsForTests();
    analytics.setTelemetryOptOut(false);
    expect(store.get(TELEMETRY_OPT_OUT_KEY)).toBeUndefined();
    analytics.setRegulatedData(true);
    const sink = await load();
    expect(calls.phInit).toBe(0);
    expect(calls.sentryInit).toBe(0);
    expect(sink).not.toBeNull();
    analytics.setRegulatedData(false);
  });
});

// posthog.reset() clears PostHog's stored opt-out, and a web sign out is no reload: autocapture and
// pageviews would resume under an anonymous id. resetUser puts the opt-out back while quiet.
describe("signing out in a quiet page", () => {
  test("a mid-session opt-out survives resetUser: PostHog stays opted out and a later capture is dropped", async () => {
    await load();
    analytics.setTelemetryOptOut(true);
    expect(ph.optedOut).toBe(true);
    analytics.resetUser();
    expect(calls.phReset).toBe(1);
    expect(ph.optedOut).toBe(true);
    runtime.posthog.capture("$pageview");
    expect(calls.phSent).toBe(0);
  });

  test("regulated data learned mid-session survives resetUser the same way", async () => {
    await load();
    analytics.setRegulatedData(true);
    analytics.resetUser();
    expect(ph.optedOut).toBe(true);
    runtime.posthog.capture("$autocapture");
    expect(calls.phSent).toBe(0);
    analytics.setRegulatedData(false);
  });

  test("a browser that is not quiet signs out as before: reset runs and capture keeps flowing", async () => {
    await load();
    analytics.resetUser();
    expect(calls.phReset).toBe(1);
    expect(calls.phOptOut).toBe(0);
    runtime.posthog.capture("$pageview");
    expect(calls.phSent).toBe(1);
  });

  test("a privacy signal that kept PostHog from loading is not turned into an opt-out call by sign out", async () => {
    setSignals({ gpc: true });
    await load();
    analytics.resetUser();
    expect(calls.phInit).toBe(0);
    expect(calls.phOptOut).toBe(0);
    expect(calls.phSent).toBe(0);
  });

  test("turning the opt-out off afterwards still releases PostHog", async () => {
    await load();
    analytics.setTelemetryOptOut(true);
    analytics.resetUser();
    analytics.setTelemetryOptOut(false);
    expect(ph.optedOut).toBe(false);
    expect(calls.phOptIn).toBe(1);
  });
});

test("restore globals", () => {
  globalThis.fetch = realFetch;
  if (!hadWindow) delete (globalThis as any).window;
});
