import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

// lib/analytics.ts is now codecast's configuration of @platform/analytics/web-runtime:
// the wiring moved to the package, the Vite env values and the "codecast" app
// name stayed here. This locks that mapping, and the error reading the package
// takes from us — the toast, the dedupe key and the Sentry event all name the
// failure in `cause`, not the wrapper it was thrown inside of.
//
// Under bun, import.meta.env IS process.env, so the module under test reads
// what is set here as long as it is set before the import below.
process.env.VITE_POSTHOG_KEY = "phc_test_key";
process.env.VITE_POSTHOG_HOST = "https://ph.test";
process.env.VITE_SENTRY_DSN = "https://dsn@sentry.test/1";
delete process.env.DEV;
delete process.env.VITE_CODECAST_INGEST_KEY;

type Calls = Record<string, unknown[][]>;
const phCalls: Calls = {};
const sentryCalls: Calls = {};
const record =
  (calls: Calls, name: string) =>
  (...args: unknown[]) => {
    (calls[name] ??= []).push(args);
  };
const last = (calls: Calls, name: string) => (calls[name] ?? []).at(-1);
const count = (calls: Calls, name: string) => (calls[name] ?? []).length;

mock.module("posthog-js/dist/module.slim.js", () => ({
  default: {
    init: record(phCalls, "init"),
    register: record(phCalls, "register"),
    identify: record(phCalls, "identify"),
    reset: record(phCalls, "reset"),
    capture: record(phCalls, "capture"),
  },
}));
mock.module("posthog-js/dist/extension-bundles.js", () => ({
  AnalyticsExtensions: {},
  SessionReplayExtensions: {},
}));
mock.module("@sentry/react", () => ({
  init: record(sentryCalls, "init"),
  setUser: record(sentryCalls, "setUser"),
  captureException: record(sentryCalls, "captureException"),
}));

const toasts: Array<[string, string]> = [];
mock.module("../errorToast", () => ({
  showErrorToast: (title: string, trace: string) => toasts.push([title, trace]),
}));

const analytics = await import("../analytics");
const { POSTHOG_REPLAY_SAMPLE_RATE } = await import("@codecast/shared/analytics");

describe("codecast's analytics configuration reaches the package", () => {
  test("keeps the browser SDK behind the idle initialization boundary", async () => {
    const source = await Bun.file(`${import.meta.dir}/../analytics.ts`).text();
    expect(source).not.toContain('from "@platform/analytics/web-runtime"');
    expect(source).toContain('import("@platform/analytics/web-runtime")');
  });

  test("loads the SDKs on init and passes the app configuration", async () => {
    expect(count(phCalls, "init")).toBe(0);
    expect(count(sentryCalls, "init")).toBe(0);
    await analytics.initAnalytics();

    const [key, options] = last(phCalls, "init") as [string, Record<string, unknown>];
    expect(key).toBe("phc_test_key");
    expect(options.api_host).toBe("https://ph.test");
    // Behavior the package owns, asserted here because codecast depends on it:
    // a sample of sessions recorded, no dead clicks, pageviews on SPA navigations.
    expect(options.disable_session_recording).toBe(false);
    expect(options.session_recording).toEqual({ sampleRate: POSTHOG_REPLAY_SAMPLE_RATE });
    expect(options.capture_dead_clicks).toBe(false);
    expect(options.capture_pageview).toBe("history_change");
    // A visitor without an account (no stored token here) keeps the PostHog
    // project's heatmap setting; the app turns heatmaps off (lib/analytics.ts).
    expect("capture_heatmaps" in options).toBe(false);

    // Dev and prod share one PostHog project, so every event carries the
    // environment; "app" keeps codecast filterable from other platform apps.
    expect(last(phCalls, "register")).toEqual([
      { platform: "web", environment: "production", app: "codecast" },
    ]);

    const [sentryOptions] = last(sentryCalls, "init") as [Record<string, any>];
    expect(sentryOptions.dsn).toBe("https://dsn@sentry.test/1");
    expect(sentryOptions.environment).toBe("production");
    expect(sentryOptions.enabled).toBe(true);
    expect(sentryOptions.initialScope.tags).toEqual({ platform: "web", app: "codecast" });
  });

  test("a link that is a key never reaches PostHog or Sentry as written", async () => {
    await analytics.initAnalytics();
    const [, options] = last(phCalls, "init") as [string, Record<string, any>];
    const sent = options.before_send({
      event: "$pageview",
      properties: { $current_url: "https://codecast.sh/share/call/k3y?t=90", $referrer: "https://codecast.sh/meet/g0lden" },
    });
    expect(JSON.stringify(sent)).not.toMatch(/k3y|g0lden/);
    expect(sent.properties.$current_url).toBe("https://codecast.sh/share/call/:token?t=90");

    const [sentryOptions] = last(sentryCalls, "init") as [Record<string, any>];
    const event = sentryOptions.beforeSend({ request: { url: "https://codecast.sh/join/inv1te" }, exception: { values: [] } });
    expect(event.request.url).toBe("https://codecast.sh/join/:token");
    const crumb = sentryOptions.beforeBreadcrumb({ category: "navigation", data: { from: "/inbox", to: "/share/k3y" } });
    expect(crumb.data).toEqual({ from: "/inbox", to: "/share/:token" });
  });

  test("scrubSecretPaths names every secret path by its shape and leaves the rest alone", () => {
    const cases: Array<[string, string]> = [
      ["/share/doc/abc123", "/share/doc/:token"],
      ["/share/abc123def", "/share/:token"],
      ["/share/abcdef", "/share/:token"],
      ["https://codecast.sh/meet/g0lden?x=1#y", "https://codecast.sh/meet/:token?x=1#y"],
      ["https://codecast.sh/a/pub-slug", "https://codecast.sh/a/:token"],
      ['a:href="/join/inv1te"nth-child="2"', 'a:href="/join/:token"nth-child="2"'],
      ["/share/call/:token", "/share/call/:token"],
      ["/repo/acme/web/blob/main/a/b.ts", "/repo/acme/web/blob/main/a/b.ts"],
      ["/calls/cl-42?t=90", "/calls/cl-42?t=90"],
      ["/documentation/guides/calls", "/documentation/guides/calls"],
    ];
    for (const [input, out] of cases) expect(analytics.scrubSecretPaths(input)).toBe(out);
  });

  test("without VITE_CODECAST_INGEST_KEY the key is the committed codecast.json's, and reporting is off when it has none", async () => {
    await analytics.initAnalytics();
    const runtime = await import("@platform/analytics/web-runtime");
    const committed = (await import("../../codecast.json")).default as { ingestKey?: string };
    expect(runtime.getCodecastSink()?.ingestKey ?? null).toBe(committed.ingestKey ?? null);
  });

  test("identify uses the id the caller passes — the Convex users._id", async () => {
    await analytics.initAnalytics();
    analytics.identifyUser("users:abc123", { email: "a@b.c" });
    expect(last(phCalls, "identify")).toEqual(["users:abc123", { email: "a@b.c" }]);
    expect(last(sentryCalls, "setUser")).toEqual([{ id: "users:abc123", email: "a@b.c" }]);
  });
});

describe("error toasts read the cause chain", () => {
  let handlers: Record<string, (e: any) => void>;

  beforeEach(async () => {
    await analytics.initAnalytics();
    handlers = {};
    toasts.length = 0;
    for (const k of Object.keys(sentryCalls)) delete sentryCalls[k];
    (globalThis as any).window = {
      addEventListener: (type: string, fn: (e: any) => void) => {
        handlers[type] = fn;
      },
    };
    analytics.setupErrorToasts();
  });

  afterEach(() => {
    delete (globalThis as any).window;
  });

  test("an uncaught wrapper is reported by the failure it hides", () => {
    const cause = new TypeError("cannot read properties of undefined (reading 'title')");
    const wrapper = new Error("Minified React error #520", { cause });
    handlers.error({ error: wrapper, message: wrapper.message, preventDefault: () => {} });

    expect(toasts.length).toBe(1);
    expect(toasts[0][0]).toBe(`Uncaught: ${cause.message}`);
    expect(toasts[0][1]).toContain("caused by: ");
    expect(last(sentryCalls, "captureException")).toEqual([
      cause,
      { extra: { source: "window.onerror" } },
    ]);
  });

  test("known-benign third party errors are neither toasted nor reported", () => {
    let prevented = 0;
    handlers.error({
      error: new Error("Could not find data for Group with id 7"),
      message: "Could not find data for Group with id 7",
      preventDefault: () => prevented++,
    });
    handlers.unhandledrejection({
      reason: new Error("Dispatch binding changed while work was in flight"),
      preventDefault: () => prevented++,
    });
    expect(prevented).toBe(2);
    expect(toasts.length).toBe(0);
    expect(count(sentryCalls, "captureException")).toBe(0);
  });

  test("one report per failure per 30s across both reporting paths", () => {
    // React's recovered-render path and the window listener share the package's
    // dedupe, so a failure arriving on both toasts once.
    const cause = new RangeError("out of range");
    analytics.reportRecoverableRenderError(new Error("Minified React error #418", { cause }), {
      componentStack: "\n at Flaky",
    });
    expect(toasts.length).toBe(1);
    expect(toasts[0][0]).toBe(`Recovered render error: ${cause.message}`);

    handlers.error({ error: cause, message: cause.message, preventDefault: () => {} });
    expect(toasts.length).toBe(1);
  });
});

// With VITE_CODECAST_INGEST_KEY set, codecast reports its own errors to
// codecast through @platform/analytics, alongside Sentry, through the same
// window listeners and dedupe (docs/architecture/external-data.md X2). Last in
// the file: it resets the runtime and loads a fresh copy of lib/analytics so
// that copy's memoized init reads the key.
describe("codecast reports its own errors to codecast when the key is set", () => {
  const KEY = "cc_ing_testtesttesttesttesttesttesttest";
  let keyed: typeof analytics;
  let runtime: typeof import("@platform/analytics/web-runtime");
  const realFetch = globalThis.fetch;

  beforeEach(async () => {
    process.env.VITE_CODECAST_INGEST_KEY = KEY;
    // Nothing here may reach the real ingest door.
    globalThis.fetch = (async () => new Response("{}", { status: 202 })) as unknown as typeof fetch;
    runtime = await import("@platform/analytics/web-runtime");
    if (!keyed) {
      runtime._resetRuntimeForTests();
      (await import("@platform/analytics/errors"))._resetErrorDeduperForTests();
      keyed = await import("../analytics?codecast" as string);
    }
    await keyed.initAnalytics();
    for (const k of Object.keys(sentryCalls)) delete sentryCalls[k];
    toasts.length = 0;
  });

  afterEach(() => {
    delete process.env.VITE_CODECAST_INGEST_KEY;
    globalThis.fetch = realFetch;
    delete (globalThis as any).window;
  });

  test("the sink is created from VITE_CODECAST_INGEST_KEY, which wins over codecast.json", () => {
    expect(runtime.getCodecastSink()?.ingestKey).toBe(KEY);
  });

  test("an uncaught error reports once to Sentry and once to codecast, by its cause", () => {
    const heard: string[] = [];
    runtime.getCodecastSink()!.onError((item) => heard.push(item.message));
    const handlers: Record<string, (e: unknown) => void> = {};
    (globalThis as any).window = {
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        handlers[type] = fn;
      },
    };
    keyed.setupErrorToasts();
    const cause = new TypeError("codecast sink cause");
    const wrapper = new Error("Minified React error #520", { cause });
    handlers.error({ error: wrapper, message: wrapper.message, preventDefault: () => {} });
    handlers.error({ error: wrapper, message: wrapper.message, preventDefault: () => {} });
    expect(heard).toEqual([cause.message]);
    expect(count(sentryCalls, "captureException")).toBe(1);
    expect(toasts.length).toBe(1);
  });

  test("known-benign errors stay out of codecast too", () => {
    const heard: unknown[] = [];
    runtime.getCodecastSink()!.onError((item) => heard.push(item));
    keyed.captureError(new Error("Dispatch binding changed while work was in flight"));
    expect(heard.length).toBe(0);
  });
});

// The sink follows the build's own backend (./codecastSinkGate): the committed
// codecast.json carries codecast.sh's key, so a build pointed anywhere else
// reports nothing unless it was given a key of its own.
describe("codecast's own sink follows the build's backend", () => {
  const saved = process.env.VITE_CONVEX_URL;
  let seq = 0;

  async function sinkFor(env: { convexUrl?: string; key?: string }) {
    if (env.convexUrl === undefined) delete process.env.VITE_CONVEX_URL;
    else process.env.VITE_CONVEX_URL = env.convexUrl;
    if (env.key === undefined) delete process.env.VITE_CODECAST_INGEST_KEY;
    else process.env.VITE_CODECAST_INGEST_KEY = env.key;
    const runtime = await import("@platform/analytics/web-runtime");
    runtime._resetRuntimeForTests();
    (await import("@platform/analytics/errors"))._resetErrorDeduperForTests();
    const fresh: typeof analytics = await import(`../analytics?gate${seq++}` as string);
    await fresh.initAnalytics();
    return runtime.getCodecastSink();
  }

  beforeEach(() => {
    globalThis.fetch = (async () => new Response("{}", { status: 202 })) as unknown as typeof fetch;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.VITE_CONVEX_URL;
    else process.env.VITE_CONVEX_URL = saved;
    delete process.env.VITE_CODECAST_INGEST_KEY;
    globalThis.fetch = realFetchForGate;
  });

  test("a build on codecast.sh's backend starts the sink with the committed key", async () => {
    const committed = (await import("../../codecast.json")).default as { ingestKey?: string };
    expect((await sinkFor({ convexUrl: "https://convex.codecast.sh" }))?.ingestKey).toBe(committed.ingestKey!);
  });

  test("a build pointed elsewhere with only the committed file starts nothing", async () => {
    expect(await sinkFor({ convexUrl: "https://convex.selfhost.example" })).toBeNull();
  });

  test("an explicit key starts on another backend and posts to that backend's door", async () => {
    const sink = await sinkFor({ convexUrl: "https://convex.selfhost.example", key: "cc_ing_gategategategategategategategate" });
    expect(sink?.ingestKey).toBe("cc_ing_gategategategategategategategate");
    expect(sink?.endpoint).toBe("https://convex.selfhost.example/cli/ingest");
  });

  test("an explicit key on a raw *.convex.cloud backend posts to its *.convex.site door", async () => {
    const sink = await sinkFor({ convexUrl: "https://happy-otter-123.convex.cloud", key: "cc_ing_gategategategategategategategate" });
    expect(sink?.endpoint).toBe("https://happy-otter-123.convex.site/cli/ingest");
  });

  test("off stops the sink even on codecast.sh's backend", async () => {
    expect(await sinkFor({ convexUrl: "https://convex.codecast.sh", key: "off" })).toBeNull();
  });

  test("an unset VITE_CONVEX_URL is codecast.sh's own build and starts the committed-key sink", async () => {
    const committed = (await import("../../codecast.json")).default as { ingestKey?: string };
    expect((await sinkFor({}))?.ingestKey).toBe(committed.ingestKey!);
  });

  test("a VITE_CONVEX_URL without a scheme starts nothing, though getConvexUrl() would fall back to codecast.sh", async () => {
    expect(await sinkFor({ convexUrl: "convex.selfhost.example" })).toBeNull();
    expect(await sinkFor({ convexUrl: "convex.codecast.sh" })).toBeNull();
    expect(await sinkFor({ convexUrl: "" })).toBeNull();
  });
});

const realFetchForGate = globalThis.fetch;
