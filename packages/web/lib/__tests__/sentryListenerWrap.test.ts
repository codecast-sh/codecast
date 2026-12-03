import { afterAll, describe, expect, mock, test } from "bun:test";

// ct-104840: a long frame from a document or window blur/change listener was
// written down as Sentry's wrapper `r` in the @sentry chunk, never the listener
// that ran, because Sentry's BrowserApiErrors integration wraps every listener
// passed to EventTarget.prototype.addEventListener by default. A
// long-animation-frame entry names the function the browser invoked, so while
// Sentry stands between the browser and the listener, the freeze record cannot
// say whose code froze the page.
//
// This runs the app's real Sentry init and checks that the listener the
// browser receives is the app's own function. (Sentry's Breadcrumbs
// integration also patches addEventListener, but passes the listener through
// untouched, which is fine.)

// PostHog is not under test here and would reach for a real browser.
mock.module("posthog-js/dist/module.slim.js", () => ({
  default: { init() {}, register() {}, identify() {}, reset() {}, capture() {} },
}));
mock.module("posthog-js/dist/extension-bundles.js", () => ({
  AnalyticsExtensions: {},
  SessionReplayExtensions: {},
}));

const g = globalThis as Record<string, unknown>;
const hadWindow = "window" in g;
// Sentry's browser SDK patches the prototypes it finds on its global object.
if (!hadWindow) g.window = globalThis;

const proto = EventTarget.prototype as unknown as Record<string, Function>;
const originalAdd = proto.addEventListener;
const originalRemove = proto.removeEventListener;
const originalSetTimeout = globalThis.setTimeout;
const originalSetInterval = globalThis.setInterval;

// Stand in for the browser, beneath anything Sentry installs: record the
// listener each addEventListener hands it. Whatever reaches here is what a
// long-animation-frame entry will name.
const reached: unknown[] = [];
proto.addEventListener = function (this: EventTarget, type: string, listener: unknown, opts?: unknown) {
  reached.push(listener);
  return originalAdd.call(this, type, listener, opts);
};

afterAll(() => {
  proto.addEventListener = originalAdd;
  proto.removeEventListener = originalRemove;
  globalThis.setTimeout = originalSetTimeout;
  globalThis.setInterval = originalSetInterval;
  if (!hadWindow) delete g.window;
});

describe("Sentry browser init (ct-104840)", () => {
  test("hands a blur/change listener to the browser as itself, not inside Sentry's wrapper", async () => {
    const runtime = await import("@platform/analytics/web-runtime");
    runtime.initAnalytics({
      sentryDsn: "https://key@127.0.0.1:9/1",
      environment: "production",
      platform: "web",
      appName: "codecast",
    });

    const target = new EventTarget();
    for (const type of ["blur", "change"]) {
      function appListener() {}
      reached.length = 0;
      target.addEventListener(type, appListener);
      expect(reached).toHaveLength(1);
      const handed = reached[0] as Function & { __sentry_original__?: unknown };
      // Sentry's wrap() keeps the app's function as __sentry_original__ on its wrapper.
      expect(handed.__sentry_original__).toBeUndefined();
      expect(handed === appListener).toBe(true);
    }
  });
});
