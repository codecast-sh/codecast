import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  KIMI_USAGE_URL,
  OPENCODE_GO_USAGE_URL,
  NO_USAGE_KEY_REASON,
  fetchGatewayJson,
  parseKimiUsages,
  parseOpenCodeGoUsage,
  maintainGatewayUsage,
  pollGatewayUsage,
  readGatewayCache,
} from "./gatewayUsage";
import { setUsageKey } from "./usageKeys";

const now = Date.parse("2026-12-15T12:00:00Z");
const H = 60 * 60 * 1000;
const TOKEN = "sk-test-usage-key-0123456789";
const PROFILE_TOKEN = "sk-profile-token-MUST-NEVER-BE-READ";

describe("parseOpenCodeGoUsage", () => {
  const body = {
    usage: {
      rolling: { status: "ok", percent: 30, resetsAt: "2026-12-15T15:00:00+00:00" },
      weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-12-18T10:00:00+02:00" },
      monthly: { status: "ok", percent: 50, resetsAt: "2027-01-01T00:00:00Z" },
    },
  };

  test("rolling is the session window, each with percent and reset in epoch ms", () => {
    expect(parseOpenCodeGoUsage(body)).toEqual({
      ok: true,
      windows: {
        session: { percent: 30, resets_at: Date.parse("2026-12-15T15:00:00Z") },
        weekly: { percent: 100, resets_at: Date.parse("2026-12-18T08:00:00Z") },
        monthly: { percent: 50, resets_at: Date.parse("2027-01-01T00:00:00Z") },
      },
    });
  });

  test("a plan that reports only some meters gives only those", () => {
    const r = parseOpenCodeGoUsage({ usage: { weekly: { percent: 12, resetsAt: "2026-12-18T00:00:00Z" } } });
    expect(r).toEqual({ ok: true, windows: { weekly: { percent: 12, resets_at: Date.parse("2026-12-18T00:00:00Z") } } });
  });

  test("any unexpected shape is unknown with a reason, never a percent", () => {
    for (const bad of [
      null,
      "x",
      [],
      {},
      { usage: null },
      { usage: {} },
      { usage: { rolling: { percent: "30", resetsAt: "2026-12-15T15:00:00Z" } } },
      { usage: { rolling: { percent: -1, resetsAt: "2026-12-15T15:00:00Z" } } },
      { usage: { rolling: { percent: 101, resetsAt: "2026-12-15T15:00:00Z" } } },
      { usage: { rolling: { percent: Number.NaN, resetsAt: "2026-12-15T15:00:00Z" } } },
      { usage: { rolling: { percent: 10, resetsAt: "tomorrow" } } },
      { usage: { rolling: { percent: 10 }, weekly: { percent: "x" } } }, // one bad meter spoils the reading
    ]) {
      const r = parseOpenCodeGoUsage(bad);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
      if (!r.ok) expect(r.reason.length).toBeGreaterThan(5);
    }
  });
});

describe("parseKimiUsages", () => {
  const detail = (limit: string, remaining: string, resetTime = "2026-12-15T17:00:00Z") => ({ limit, remaining, resetTime });
  const window = (duration: number, timeUnit = "TIME_UNIT_MINUTE") => ({ duration, timeUnit });

  test("a 300 minute limit is the session window and percent is the share used", () => {
    const r = parseKimiUsages({ limits: [{ window: window(300), detail: detail("100", "85") }] });
    expect(r).toEqual({ ok: true, windows: { session: { percent: 15, resets_at: Date.parse("2026-12-15T17:00:00Z") } }, quota: [] });
  });

  test("weekly and monthly are named only by an explicit window length", () => {
    const r = parseKimiUsages({
      limits: [
        { window: window(300), detail: { limit: 50, used: 10, resetTime: "2026-12-15T17:00:00Z" } },
        { window: window(7, "TIME_UNIT_DAY"), detail: detail("1000", "250", "2026-12-20T00:00:00Z") },
        { window: window(30, "TIME_UNIT_DAY"), detail: detail("4000", "1000", "2027-01-10T00:00:00Z") },
      ],
    });
    expect(r).toEqual({
      ok: true,
      windows: {
        session: { percent: 20, resets_at: Date.parse("2026-12-15T17:00:00Z") },
        weekly: { percent: 75, resets_at: Date.parse("2026-12-20T00:00:00Z") },
        monthly: { percent: 75, resets_at: Date.parse("2027-01-10T00:00:00Z") },
      },
      quota: [],
    });
  });

  test("a top-level usage summary has no stated span, so it is a Quota and never a named window", () => {
    const r = parseKimiUsages({ usage: detail("500", "200", "2026-12-19T00:00:00Z"), limits: [{ window: window(300), detail: detail("100", "100") }] });
    expect(r).toEqual({
      ok: true,
      windows: { session: { percent: 0, resets_at: Date.parse("2026-12-15T17:00:00Z") } },
      quota: [{ percent: 60, resets_at: Date.parse("2026-12-19T00:00:00Z") }],
    });
  });

  test("a window of another length is a Quota, not guessed into a slot", () => {
    const r = parseKimiUsages({ limits: [{ window: window(60), detail: detail("10", "5") }] });
    expect(r.ok && r.windows).toEqual({});
    expect(r.ok && r.quota).toEqual([{ percent: 50, resets_at: Date.parse("2026-12-15T17:00:00Z") }]);
  });

  test("proto3 JSON drops at most one of used and remaining, so a limit with neither is unknown, not fully spent", () => {
    const resetTime = "2026-12-15T17:00:00Z";
    expect(parseKimiUsages({ limits: [{ window: window(300), detail: { limit: "100", resetTime } }] }).ok).toBe(false);
    expect(parseKimiUsages({ usage: { limit: "500", resetTime } }).ok).toBe(false);
    expect(parseKimiUsages({ usage: { limit: "100", resetTime }, limits: [] }).ok).toBe(false);
  });

  test("a window with no limit is still unknown, and so is a used or remaining that is present but not a number", () => {
    const resetTime = "2026-12-15T17:00:00Z";
    for (const detail of [
      { remaining: "5", resetTime },
      { used: "5", resetTime },
      { resetTime },
      { limit: "100", remaining: "abc", resetTime },
      { limit: "100", used: "x", resetTime },
      { limit: "100", used: null, resetTime },
    ]) {
      expect(parseKimiUsages({ limits: [{ window: window(300), detail }] }).ok, JSON.stringify(detail)).toBe(false);
    }
  });

  test("any unexpected shape is unknown with a reason", () => {
    for (const bad of [
      null,
      [],
      {},
      { limits: [] },
      { limits: "x" },
      { limits: [{}] },
      { limits: [{ window: window(300), detail: detail("0", "0") }] }, // no divide by zero
      { limits: [{ window: window(300), detail: detail("100", "150") }] }, // more left than the limit
      { limits: [{ window: window(300), detail: detail("100", "-5") }] },
      { limits: [{ window: window(300), detail: detail("abc", "5") }] },
      { limits: [{ window: window(300), detail: detail("100", "5", "soon") }] },
      { limits: [{ window: window(300, "TIME_UNIT_FORTNIGHT"), detail: detail("100", "5") }] },
      { limits: [{ window: window(300), detail: detail("100", "5") }, { window: 7, detail: 7 }] }, // one bad entry spoils it
      { usage: "x", limits: [{ window: window(300), detail: detail("100", "5") }] },
    ]) {
      const r = parseKimiUsages(bad);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("fetchGatewayJson", () => {
  const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, ...init });

  test("sends the key as a Bearer token to the one URL and never follows a redirect", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const r = await fetchGatewayJson(OPENCODE_GO_USAGE_URL, TOKEN, {
      fetchImpl: (async (url: string, init: RequestInit) => { seen.push({ url, init }); return json({ a: 1 }); }) as unknown as typeof fetch,
    });
    expect(r).toEqual({ ok: true, json: { a: 1 } });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://opencode.ai/inference/go/v1/usage");
    expect((seen[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]!.init.redirect).toBe("manual");
    expect(seen[0]!.init.method).toBe("GET");
  });

  test("a redirect is a failure: the key must not be forwarded", async () => {
    const r = await fetchGatewayJson(KIMI_USAGE_URL, TOKEN, {
      fetchImpl: (async () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } })) as unknown as typeof fetch,
    });
    expect(r.ok).toBe(false);
  });

  test("refusals, other statuses, non-JSON and oversized bodies fail with a fixed reason that never holds the key", async () => {
    const cases: [Response, RegExp][] = [
      [new Response("no", { status: 401 }), /refused the key/],
      [new Response("no", { status: 403 }), /refused the key/],
      [new Response("slow down", { status: 429 }), /429/],
      [new Response("boom", { status: 500 }), /500/],
      [new Response("<html>", { status: 200 }), /not JSON/],
      [new Response("x".repeat(5000), { status: 200 }), /too large/],
    ];
    for (const [res, re] of cases) {
      const r = await fetchGatewayJson(OPENCODE_GO_USAGE_URL, TOKEN, { fetchImpl: (async () => res) as unknown as typeof fetch, maxBytes: 1024 });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.reason).toMatch(re);
        expect(r.reason).not.toContain(TOKEN);
      }
    }
  });

  test("a body that streams past the limit is cut off, whatever it declares", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(512));
        if (pulled > 1000) controller.close();
      },
    });
    const r = await fetchGatewayJson(OPENCODE_GO_USAGE_URL, TOKEN, { fetchImpl: (async () => new Response(body, { status: 200 })) as unknown as typeof fetch, maxBytes: 2048 });
    expect(r.ok).toBe(false);
    expect(pulled).toBeLessThan(20);
  });

  test("a hung endpoint times out and a network error is named without its message", async () => {
    const hung = await fetchGatewayJson(OPENCODE_GO_USAGE_URL, TOKEN, {
      timeoutMs: 20,
      fetchImpl: ((_url: string, init: RequestInit) => new Promise((_res, rej) => init.signal!.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))))) as unknown as typeof fetch,
    });
    expect(hung).toEqual({ ok: false, reason: "timed out" });
    const down = await fetchGatewayJson(OPENCODE_GO_USAGE_URL, TOKEN, { fetchImpl: (async () => { throw new Error(`connect failed with ${TOKEN}`); }) as unknown as typeof fetch });
    expect(down).toEqual({ ok: false, reason: "network error" });
  });
});

describe("the poll", () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-usage-"));
    saved.CODECAST_DIR = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = path.join(dir, "codecast");
    fs.mkdirSync(process.env.CODECAST_DIR, { recursive: true });
  });
  afterEach(() => {
    if (saved.CODECAST_DIR === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = saved.CODECAST_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // A profile as a person has it: the endpoint AND a token of its own in settings, which the reader must leave alone.
  const profileDir = (id: string, baseUrl: string): string => {
    const d = path.join(dir, `.claude-${id}`);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: PROFILE_TOKEN, ANTHROPIC_API_KEY: PROFILE_TOKEN } }));
    return d;
  };
  const entry = (id: string, d: string) => ({ profile: { id, models: [] }, dir: d });
  const goBody = JSON.stringify({ usage: { rolling: { percent: 30, resetsAt: "2026-12-15T15:00:00Z" } } });

  /** A fetch that records everything it is given, so a test can look for a token in any of it. */
  const recorder = (answer: () => Response | Promise<Response>) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(); }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  };

  test("a profile with a usage key is read from its gateway's fixed URL with that key, and only percents reach the cache", async () => {
    const go = profileDir("go", "https://opencode.ai/zen/go");
    setUsageKey("go", "opencode-go", TOKEN);
    const { calls, fetchImpl } = recorder(() => new Response(goBody, { status: 200 }));
    const out = await pollGatewayUsage({ now, profiles: [entry("go", go)], fetchImpl });
    expect(calls.map((c) => c.url)).toEqual([OPENCODE_GO_USAGE_URL]);
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(out.go).toMatchObject({ provider: "opencode-go", fetched_at: now, session: { percent: 30 } });
    const raw = fs.readFileSync(path.join(process.env.CODECAST_DIR!, "gateway-usage.json"), "utf8");
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toContain("opencode.ai");
    expect(readGatewayCache().profiles.go).toMatchObject({ provider: "opencode-go", session: { percent: 30 } });
  });

  test("the profile's own token never reaches fetch, the cache or the result, with or without a usage key", async () => {
    const go = profileDir("go", "https://opencode.ai/zen/go");
    const noKey = profileDir("nokey", "https://api.kimi.com/coding/");
    setUsageKey("go", "opencode-go", TOKEN);
    const { calls, fetchImpl } = recorder(() => new Response(goBody, { status: 200 }));
    const out = await pollGatewayUsage({ now, profiles: [entry("go", go), entry("nokey", noKey)], fetchImpl });
    expect(calls).toHaveLength(1); // the profile without a usage key is not called, whatever its settings hold
    const everything = JSON.stringify({ calls, out, cache: fs.readFileSync(path.join(process.env.CODECAST_DIR!, "gateway-usage.json"), "utf8") });
    expect(everything).not.toContain(PROFILE_TOKEN);
  });

  test("a gateway profile with no usage key is unknown with that reason and costs no request", async () => {
    const go = profileDir("go", "https://opencode.ai/zen/go");
    const { calls, fetchImpl } = recorder(() => new Response(goBody));
    const out = await pollGatewayUsage({ now, profiles: [entry("go", go)], fetchImpl });
    expect(calls).toEqual([]);
    expect(out.go).toEqual({ provider: "opencode-go", fetched_at: now, reason: NO_USAGE_KEY_REASON });
    expect(NO_USAGE_KEY_REASON).toBe("no usage key set");
  });

  test("a key's own provider sends it to that provider's URL, even for an endpoint the daemon does not recognize", async () => {
    const custom = profileDir("custom", "https://llm.example.com/anthropic");
    setUsageKey("custom", "kimi", TOKEN);
    const { calls, fetchImpl } = recorder(() => new Response(JSON.stringify({ limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "10", remaining: "5", resetTime: "2026-12-15T17:00:00Z" } }] })));
    const out = await pollGatewayUsage({ now, profiles: [entry("custom", custom)], fetchImpl });
    expect(calls.map((c) => c.url)).toEqual([KIMI_USAGE_URL]);
    expect(out.custom).toMatchObject({ provider: "kimi", session: { percent: 50 } });
  });

  test("the daemon's tick skips a remote device: no request, no cache", async () => {
    const go = profileDir("go", "https://opencode.ai/zen/go");
    setUsageKey("go", "opencode-go", TOKEN);
    const { calls, fetchImpl } = recorder(() => new Response(goBody));
    await maintainGatewayUsage({ now, remote: true, profiles: [entry("go", go)], fetchImpl });
    expect(calls).toEqual([]);
    expect(fs.existsSync(path.join(process.env.CODECAST_DIR!, "gateway-usage.json"))).toBe(false);
    await maintainGatewayUsage({ now, remote: false, profiles: [entry("go", go)], fetchImpl });
    expect(calls).toHaveLength(1);
    expect(readGatewayCache().profiles.go).toMatchObject({ provider: "opencode-go", session: { percent: 30 } });
  });

  test("the tick asks the machine itself when no one says: CODECAST_REMOTE_DEVICE=1 means remote", async () => {
    const go = profileDir("go", "https://opencode.ai/zen/go");
    setUsageKey("go", "opencode-go", TOKEN);
    const { calls, fetchImpl } = recorder(() => new Response(goBody));
    const was = process.env.CODECAST_REMOTE_DEVICE;
    process.env.CODECAST_REMOTE_DEVICE = "1";
    try {
      await maintainGatewayUsage({ now, profiles: [entry("go", go)], fetchImpl });
    } finally {
      if (was === undefined) delete process.env.CODECAST_REMOTE_DEVICE;
      else process.env.CODECAST_REMOTE_DEVICE = was;
    }
    expect(calls).toEqual([]);
  });

  test("a failed read is recorded as unknown with a reason, and the key is in no part of the result", async () => {
    const k = profileDir("k", "https://api.kimi.com/coding/");
    setUsageKey("k", "kimi", TOKEN);
    const out = await pollGatewayUsage({ now, profiles: [entry("k", k)], fetchImpl: (async () => new Response("no", { status: 401 })) as unknown as typeof fetch });
    expect(out.k!.provider).toBe("kimi");
    expect(out.k!.reason).toMatch(/refused the key/);
    expect(out.k).not.toHaveProperty("session");
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  test("an unexpected Kimi shape is unknown, and the endpoint is not asked twice", async () => {
    const k = profileDir("k", "https://api.kimi.com/coding/");
    setUsageKey("k", "kimi", TOKEN);
    const { calls, fetchImpl } = recorder(() => new Response(JSON.stringify({ surprise: true })));
    const out = await pollGatewayUsage({ now, profiles: [entry("k", k)], fetchImpl });
    expect(calls).toHaveLength(1);
    expect(out.k!.reason).toBeTruthy();
    expect(out.k).not.toHaveProperty("session");
  });

  test("nothing is logged: a failing fetch that carries the key in its error leaves every console quiet", async () => {
    const go = profileDir("go", "https://opencode.ai/zen/go");
    setUsageKey("go", "opencode-go", TOKEN);
    const logged: string[] = [];
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const orig = methods.map((m) => console[m]);
    methods.forEach((m) => { console[m] = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); }; });
    try {
      const out = await pollGatewayUsage({ now, profiles: [entry("go", go)], fetchImpl: (async () => { throw new Error(`connect failed with ${TOKEN}`); }) as unknown as typeof fetch });
      expect(out.go!.reason).toBe("network error");
      expect(JSON.stringify(out)).not.toContain(TOKEN);
    } finally {
      methods.forEach((m, i) => { console[m] = orig[i]!; });
    }
    expect(logged).toEqual([]);
  });

  test("any other profile is listed with a reason and costs no request, even with a usage key's absence", async () => {
    const other = profileDir("other", "https://llm.example.com/anthropic");
    const { calls, fetchImpl } = recorder(() => new Response("{}"));
    const out = await pollGatewayUsage({ now, profiles: [entry("other", other)], fetchImpl });
    expect(calls).toEqual([]);
    expect(out.other).toMatchObject({ provider: null, fetched_at: now });
    expect(out.other!.reason).toMatch(/no usage reader/);
    expect(JSON.stringify(out)).not.toContain("llm.example.com");
  });

  test("a profile that went away is dropped from the cache on the next poll", async () => {
    const go = profileDir("go", "https://llm.example.com");
    await pollGatewayUsage({ now, profiles: [entry("go", go)], fetchImpl: (async () => new Response("{}")) as unknown as typeof fetch });
    expect(Object.keys(readGatewayCache().profiles)).toEqual(["go"]);
    await pollGatewayUsage({ now: now + H, profiles: [], fetchImpl: (async () => new Response("{}")) as unknown as typeof fetch });
    expect(readGatewayCache().profiles).toEqual({});
  });

  test("readGatewayCache survives a missing or corrupt file", () => {
    expect(readGatewayCache().profiles).toEqual({});
    fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "gateway-usage.json"), "{nope");
    expect(readGatewayCache().profiles).toEqual({});
  });
});
