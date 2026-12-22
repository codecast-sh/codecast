import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { MAX_ACCOUNTS, fetchSourceJson, parseUsageSourceResponse, pollExternalUsage, readExternalCache } from "./externalUsage";
import { maintainGatewayUsage } from "./gatewayUsage";
import { pointCodecastDir } from "./test-helpers/codecastDir";
import { setUsageSource } from "./usageSources";

const now = Date.parse("2026-12-22T12:00:00Z");
const H = 60 * 60 * 1000;
const KEY = ["usage", "source", "key", "0123456789"].join("-");

const win = (kind: string, percent: unknown, resets_at?: unknown) => ({ kind, percent, ...(resets_at !== undefined ? { resets_at } : {}) });
const body = (accounts: unknown[] = [{ id: "a", label: "Team seat", windows: [win("session", 30, "2026-12-22T15:00:00Z"), win("weekly", 12.345, "2026-12-27T00:00:00+02:00"), win("monthly", 100)] }]) => ({ version: 1, accounts });
const reason = (b: unknown) => {
  const r = parseUsageSourceResponse(b, now);
  return r.ok ? null : r.reason;
};

describe("parseUsageSourceResponse", () => {
  test("a version 1 answer becomes accounts with percents and resets in epoch ms", () => {
    expect(parseUsageSourceResponse(body(), now)).toEqual({
      ok: true,
      accounts: [{
        id: "a",
        label: "Team seat",
        session: { percent: 30, resets_at: Date.parse("2026-12-22T15:00:00Z") },
        weekly: { percent: 12.35, resets_at: Date.parse("2026-12-26T22:00:00Z") },
        monthly: { percent: 100 },
      }],
    });
  });

  test("a reset may be left out or null, and a window of any one kind may stand alone", () => {
    const r = parseUsageSourceResponse(body([{ id: "a", label: "x", windows: [win("weekly", 0, null)] }]), now);
    expect(r).toEqual({ ok: true, accounts: [{ id: "a", label: "x", weekly: { percent: 0 } }] });
  });

  test("anything but exactly version 1 is unknown", () => {
    for (const b of [null, [], "x", 5, {}, { accounts: [] }, { version: 2, accounts: [] }, { version: "1", accounts: [] }, { ...body(), version: 1.5 }]) {
      expect(parseUsageSourceResponse(b, now).ok).toBe(false);
    }
    expect(reason({ ...body(), extra: 1 })).toContain("unknown field at the top level");
  });

  test("the number of accounts and windows is bounded", () => {
    const acc = (i: number) => ({ id: `id${i}`, label: `L${i}`, windows: [win("session", 1)] });
    expect(parseUsageSourceResponse(body(Array.from({ length: MAX_ACCOUNTS }, (_, i) => acc(i))), now).ok).toBe(true);
    expect(reason(body(Array.from({ length: MAX_ACCOUNTS + 1 }, (_, i) => acc(i))))).toContain("more than");
    expect(reason(body([]))).toContain("no accounts");
    expect(reason(body([{ id: "a", label: "x", windows: [] }]))).toContain("bad windows list");
    expect(reason(body([{ id: "a", label: "x", windows: [win("session", 1), win("weekly", 1), win("monthly", 1), win("session", 1)] }]))).toContain("bad windows list");
    expect(reason(body([{ id: "a", label: "x", windows: [win("session", 1), win("session", 2)] }]))).toContain("repeats a kind");
    expect(reason(body([acc(1), acc(1)]))).toContain("repeats an id");
  });

  test("ids and labels are bounded and carry no control characters", () => {
    const one = (o: object) => body([{ id: "a", label: "x", windows: [win("session", 1)], ...o }]);
    expect(reason(one({ label: "" }))).toContain("bad label");
    expect(reason(one({ label: "   " }))).toContain("bad label");
    expect(reason(one({ label: "x".repeat(81) }))).toContain("bad label");
    expect(parseUsageSourceResponse(one({ label: "x".repeat(80) }), now).ok).toBe(true);
    expect(reason(one({ label: "red\u001b[31m" }))).toContain("bad label");
    expect(reason(one({ label: "a\nb" }))).toContain("bad label");
    // the bidirectional controls, zero-width and directional marks, invisible format characters, and the line and paragraph separators
    for (const c of ["\ufeff", "\u2060", "\u2064", "\u00ad", "\u{e0041}", "\u202a", "\u202e", "\u2066", "\u2069", "\u200b", "\u200c", "\u200d", "\u200e", "\u200f", "\u061c", "\u2028", "\u2029", "\u0085", "\u007f"]) {
      expect(reason(one({ label: `a${c}b` }))).toContain("bad label");
    }
    expect(parseUsageSourceResponse(one({ label: "Équipe 日本 \u{1f680} (2)" }), now).ok).toBe(true);
    expect(reason(one({ label: 5 }))).toContain("bad label");
    expect(reason(one({ id: "" }))).toContain("bad id");
    expect(reason(one({ id: "a b" }))).toContain("bad id");
    expect(reason(one({ id: "x".repeat(65) }))).toContain("bad id");
    expect(reason(one({ id: 3 }))).toContain("bad id");
  });

  test("a percent must be a number from 0 to 100", () => {
    for (const p of [-1, 100.01, "50", null, NaN, Infinity, true, [50]]) {
      expect(reason(body([{ id: "a", label: "x", windows: [win("session", p)] }]))).toContain("bad percent");
    }
    for (const p of [0, 100, 99.99]) expect(parseUsageSourceResponse(body([{ id: "a", label: "x", windows: [win("session", p)] }]), now).ok).toBe(true);
  });

  test("a reset must be ISO 8601 with an offset and not absurdly far ahead", () => {
    const bad = ["2026-12-22T15:00:00", "2026-12-22", "1766000000", 1766000000000, "tomorrow", "2026-13-40T00:00:00Z", "2030-01-01T00:00:00Z", "", true];
    for (const r of bad) expect(reason(body([{ id: "a", label: "x", windows: [win("session", 1, r)] }]))).toContain("bad resets_at");
    expect(parseUsageSourceResponse(body([{ id: "a", label: "x", windows: [win("monthly", 1, "2027-01-20T00:00:00.000Z")] }]), now).ok).toBe(true);
  });

  test("an account with a window that had already reset is kept as stale, with no window and no percent", () => {
    for (const at of [new Date(now - H).toISOString(), new Date(now - 10 * 24 * H).toISOString(), new Date(now).toISOString()]) {
      const r = parseUsageSourceResponse(body([{ id: "a", label: "x", windows: [win("weekly", 100, at)] }, { id: "b", label: "y", windows: [win("session", 5, new Date(now + H).toISOString())] }]), now);
      expect(r).toEqual({ ok: true, accounts: [{ id: "a", label: "x", stale: true }, { id: "b", label: "y", session: { percent: 5, resets_at: now + H } }] });
    }
    // one stale window spoils the account, even beside a live one
    const mixed = parseUsageSourceResponse(body([{ id: "a", label: "x", windows: [win("session", 5, new Date(now + H).toISOString()), win("weekly", 100, new Date(now - H).toISOString())] }]), now);
    expect(mixed).toEqual({ ok: true, accounts: [{ id: "a", label: "x", stale: true }] });
  });

  test("an unknown field or kind anywhere is unknown, and a refusal never repeats a value from the answer", () => {
    expect(reason(body([{ id: "a", label: "x", windows: [win("session", 1)], plan: "pro" }]))).toContain("accounts[0] has an unknown field");
    expect(reason(body([{ id: "a", label: "x", windows: [{ ...win("session", 1), used: 3 }] }]))).toContain("windows[0] has an unknown field");
    expect(reason(body([{ id: "a", label: "x", windows: [win("daily", 1)] }]))).toContain("bad kind");
    expect(reason(body([{ id: "a", label: "x", windows: ["session"] }]))).toContain("not an object");
    const leaky = reason(body([{ id: "a", label: "x", windows: [win("SECRET-KIND", 1)] }]));
    expect(leaky).not.toContain("SECRET");
  });
});

describe("fetchSourceJson", () => {
  const res = (b: unknown, init: ResponseInit = { status: 200 }) => new Response(typeof b === "string" ? b : JSON.stringify(b), init);
  const recorder = (answers: (url: string, n: number) => Response | Promise<Response>) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => { calls.push({ url, init: { ...init, headers: { ...(init.headers as Record<string, string>) } } }); return answers(url, calls.length); }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  };

  test("sends the key as a Bearer header to the URL, with no redirect following of its own", async () => {
    const { calls, fetchImpl } = recorder(() => res(body()));
    const r = await fetchSourceJson("https://usage.example.com/v1", KEY, { fetchImpl });
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://usage.example.com/v1");
    expect(calls[0]!.init.headers).toMatchObject({ Authorization: `Bearer ${KEY}` });
    expect(calls[0]!.init.redirect).toBe("manual");
  });

  test("a source with no key is asked with no Authorization header at all", async () => {
    const { calls, fetchImpl } = recorder(() => res(body()));
    await fetchSourceJson("http://localhost:8787/usage", undefined, { fetchImpl });
    expect(Object.keys(calls[0]!.init.headers as object)).not.toContain("Authorization");
  });

  test("a URL the policy refuses is never requested", async () => {
    const { calls, fetchImpl } = recorder(() => res(body()));
    for (const u of ["http://example.com/u", "http://localtest.me/u", "https://user@example.com/u", "https://example.com/u?k=1", "ftp://example.com/u"]) {
      const r = await fetchSourceJson(u, KEY, { fetchImpl });
      expect(r.ok).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });

  test("a redirect to another origin is not followed and the key is not sent there", async () => {
    for (const to of ["https://evil.example/u", "http://localhost/u", "https://usage.example.com:8443/u", "http://usage.example.com/u", "https://sub.usage.example.com/u"]) {
      const { calls, fetchImpl } = recorder(() => new Response(null, { status: 302, headers: { location: to } }));
      const r = await fetchSourceJson("https://usage.example.com/v1", KEY, { fetchImpl });
      expect(r).toMatchObject({ ok: false });
      expect(calls).toHaveLength(1);
      expect(JSON.stringify(r)).not.toContain(KEY);
    }
  });

  test("a redirect with no usable Location fails", async () => {
    for (const headers of [{} as Record<string, string>, { location: "https://[bad" }, { location: "https://u:p@usage.example.com/x" }]) {
      const { fetchImpl } = recorder(() => new Response(null, { status: 301, headers }));
      expect((await fetchSourceJson("https://usage.example.com/v1", KEY, { fetchImpl })).ok).toBe(false);
    }
  });

  test("a redirect inside the same origin is followed, at most three times", async () => {
    const hops = recorder((_url, n) => (n < 3 ? new Response(null, { status: 308, headers: { location: `/v${n + 1}/usage` } }) : res(body())));
    const r = await fetchSourceJson("https://usage.example.com/v1", KEY, { fetchImpl: hops.fetchImpl });
    expect(r.ok).toBe(true);
    expect(hops.calls.map((c) => c.url)).toEqual(["https://usage.example.com/v1", "https://usage.example.com/v2/usage", "https://usage.example.com/v3/usage"]);
    for (const c of hops.calls) expect(c.init.headers).toMatchObject({ Authorization: `Bearer ${KEY}` });
    const loop = recorder(() => new Response(null, { status: 302, headers: { location: "/again" } }));
    expect(await fetchSourceJson("https://usage.example.com/v1", KEY, { fetchImpl: loop.fetchImpl })).toEqual({ ok: false, reason: "too many redirects" });
    expect(loop.calls).toHaveLength(4);
  });

  test("a same-origin redirect cannot smuggle credentials or a query in", async () => {
    const { fetchImpl } = recorder(() => new Response(null, { status: 302, headers: { location: "/x?token=1" } }));
    expect((await fetchSourceJson("https://usage.example.com/v1", KEY, { fetchImpl })).ok).toBe(false);
  });

  test("refusals and failures are fixed phrases that never hold the key", async () => {
    const cases: [() => Response, RegExp][] = [
      [() => res("no", { status: 401 }), /refused the key/],
      [() => res("no", { status: 403 }), /refused the key/],
      [() => res("slow", { status: 429 }), /429/],
      [() => res("boom", { status: 500 }), /500/],
      [() => res("<html>", { status: 200 }), /not JSON/],
      [() => res("x".repeat(5000), { status: 200 }), /too large/],
    ];
    for (const [make, re] of cases) {
      const r = await fetchSourceJson("https://usage.example.com/v1", KEY, { fetchImpl: (async () => make()) as unknown as typeof fetch, maxBytes: 1024 });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.reason).toMatch(re);
        expect(r.reason).not.toContain(KEY);
      }
    }
    const nokey = await fetchSourceJson("https://usage.example.com/v1", undefined, { fetchImpl: (async () => res("no", { status: 401 })) as unknown as typeof fetch });
    expect(nokey).toMatchObject({ ok: false, reason: expect.stringContaining("wants a key") });
  });

  test("a body that streams past the limit is cut off while it streams, whatever it declares", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(512));
        if (pulled > 1000) controller.close();
      },
    });
    const r = await fetchSourceJson("https://usage.example.com/v1", KEY, { fetchImpl: (async () => new Response(stream, { status: 200 })) as unknown as typeof fetch, maxBytes: 2048 });
    expect(r).toEqual({ ok: false, reason: "response too large" });
    expect(pulled).toBeLessThan(20);
  });

  test("a hung source and a body that never ends time out, and a network error names no message", async () => {
    const hung = await fetchSourceJson("https://usage.example.com/v1", KEY, {
      timeoutMs: 20,
      fetchImpl: ((_url: string, init: RequestInit) => new Promise((_res, rej) => init.signal!.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))))) as unknown as typeof fetch,
    });
    expect(hung).toEqual({ ok: false, reason: "timed out" });
    const slow = await fetchSourceJson("https://usage.example.com/v1", KEY, {
      timeoutMs: 20,
      fetchImpl: (async (_url: string, init: RequestInit) => new Response(new ReadableStream<Uint8Array>({
        start(controller) { init.signal!.addEventListener("abort", () => controller.error(new Error("aborted"))); },
      }), { status: 200 })) as unknown as typeof fetch,
    });
    expect(slow).toEqual({ ok: false, reason: "timed out" });
    const down = await fetchSourceJson("https://usage.example.com/v1", KEY, { fetchImpl: (async () => { throw new Error(`connect failed with ${KEY}`); }) as unknown as typeof fetch });
    expect(down).toEqual({ ok: false, reason: "network error" });
  });
});

describe("the poll", () => {
  let dir: string;
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.CODECAST_DIR;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "external-usage-"));
    pointCodecastDir(dir);
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const fakeFetch = (answer: (url: string) => Response | Promise<Response>) => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => { calls.push({ url, headers: { ...(init.headers as Record<string, string>) } }); return answer(url); }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  };

  test("each source is read with its own key, and the cache holds readings and reasons, never a key or a URL", async () => {
    setUsageSource("good", { url: "https://good.example.com/v1", key: KEY, maps_to: { kind: "agent", id: "codex" } });
    setUsageSource("down", { url: "https://down.example.com/v1", maps_to: { kind: "agent", id: "codex" } });
    setUsageSource("weird", { url: "http://localhost:9000/u", maps_to: { kind: "agent", id: "codex" } });
    const { calls, fetchImpl } = fakeFetch((url) => url.includes("good") ? new Response(JSON.stringify(body())) : url.includes("down") ? new Response("x", { status: 500 }) : new Response(JSON.stringify({ version: 1, accounts: "nope" })));
    const out = await pollExternalUsage({ now, fetchImpl });
    expect(out.good).toMatchObject({ fetched_at: now, accounts: [{ id: "a", label: "Team seat" }] });
    expect(out.down).toEqual({ fetched_at: now, reason: "HTTP 500" });
    expect(out.weird).toEqual({ fetched_at: now, reason: "unexpected response: accounts is not a list" });
    // the key went with its own request only
    expect(calls.filter((c) => c.headers.Authorization).map((c) => c.url)).toEqual(["https://good.example.com/v1"]);
    const file = path.join(dir, "external-usage.json");
    const text = fs.readFileSync(file, "utf8");
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("example.com");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(readExternalCache().sources.good!.accounts![0]!.weekly!.percent).toBe(12.35);
  });

  test("an entry whose URL the policy refuses is not requested and holds no reading", async () => {
    fs.writeFileSync(path.join(dir, "usage-sources.json"), JSON.stringify({ version: 1, sources: { bad: { url: "http://example.com/u", maps_to: { kind: "agent", id: "codex" } } } }));
    const { calls, fetchImpl } = fakeFetch(() => new Response(JSON.stringify(body())));
    const out = await pollExternalUsage({ now, fetchImpl });
    expect(out).toEqual({});
    expect(calls).toHaveLength(0);
  });

  test("a source that is set aside is never asked, so its key stays home", async () => {
    // go has a usage key of its own, gone is no profile here, nope is no agent, and dup is the second source of go2
    setUsageSource("a-keyed", { url: "https://keyed.example.com/v1", key: KEY, maps_to: { kind: "profile", id: "go" } });
    setUsageSource("b-gone", { url: "https://gone.example.com/v1", key: KEY, maps_to: { kind: "profile", id: "gone" } });
    setUsageSource("c-nope", { url: "https://nope.example.com/v1", key: KEY, maps_to: { kind: "agent", id: "nope" } });
    setUsageSource("d-first", { url: "https://first.example.com/v1", key: KEY, maps_to: { kind: "profile", id: "go2" } });
    setUsageSource("e-dup", { url: "https://dup.example.com/v1", key: KEY, maps_to: { kind: "profile", id: "go2" } });
    setUsageSource("f-agent", { url: "https://agent.example.com/v1", key: KEY, maps_to: { kind: "agent", id: "codex" } });
    const { calls, fetchImpl } = fakeFetch(() => new Response(JSON.stringify(body([{ id: "go2", label: "x", windows: [win("weekly", 5)] }]))));
    const out = await pollExternalUsage({ now, fetchImpl, profileIds: new Set(["go", "go2"]), keyedProfiles: new Set(["go"]) });
    expect(Object.keys(out).sort()).toEqual(["d-first", "f-agent"]);
    expect(calls.map((c) => c.url).sort()).toEqual(["https://agent.example.com/v1", "https://first.example.com/v1"]);
    expect(Object.keys(readExternalCache().sources).sort()).toEqual(["d-first", "f-agent"]);
  });

  test("a readings file of another version is read as empty", () => {
    fs.writeFileSync(path.join(dir, "external-usage.json"), JSON.stringify({ version: 2, sources: { s: { fetched_at: now, accounts: [{ id: "a", label: "x", weekly: { percent: 1 } }] } } }));
    expect(readExternalCache().sources).toEqual({});
    fs.writeFileSync(path.join(dir, "external-usage.json"), JSON.stringify({ version: 1, sources: { s: { fetched_at: now, reason: "HTTP 500" } } }));
    expect(readExternalCache().sources).toEqual({ s: { fetched_at: now, reason: "HTTP 500" } });
  });

  test("a failure after a good reading replaces it with the reason: the old percents do not linger", async () => {
    setUsageSource("s", { url: "https://good.example.com/v1", maps_to: { kind: "agent", id: "codex" } });
    await pollExternalUsage({ now, fetchImpl: fakeFetch(() => new Response(JSON.stringify(body()))).fetchImpl });
    await pollExternalUsage({ now: now + 1000, fetchImpl: fakeFetch(() => new Response("x", { status: 503 })).fetchImpl });
    expect(readExternalCache().sources.s).toEqual({ fetched_at: now + 1000, reason: "HTTP 503" });
  });

  test("a removed source leaves the cache on the next poll, and no sources and no file writes nothing", async () => {
    const { fetchImpl } = fakeFetch(() => new Response(JSON.stringify(body())));
    await pollExternalUsage({ now, fetchImpl });
    expect(fs.existsSync(path.join(dir, "external-usage.json"))).toBe(false);
    setUsageSource("s", { url: "https://good.example.com/v1", maps_to: { kind: "agent", id: "codex" } });
    await pollExternalUsage({ now, fetchImpl });
    fs.rmSync(path.join(dir, "usage-sources.json"));
    await pollExternalUsage({ now, fetchImpl });
    expect(readExternalCache().sources).toEqual({});
  });

  test("the daemon's tick reads the sources too, and skips them on a remote device", async () => {
    setUsageSource("s", { url: "https://good.example.com/v1", maps_to: { kind: "agent", id: "codex" } });
    const { calls, fetchImpl } = fakeFetch(() => new Response(JSON.stringify(body())));
    await maintainGatewayUsage({ now, fetchImpl, profiles: [], remote: true });
    expect(calls).toHaveLength(0);
    await maintainGatewayUsage({ now, fetchImpl, profiles: [], remote: false });
    expect(calls.map((c) => c.url)).toEqual(["https://good.example.com/v1"]);
    expect(readExternalCache().sources.s!.accounts).toHaveLength(1);
  });

  test("a key sent over http to loopback never goes through HTTP_PROXY", async () => {
    const viaProxy: (string | null)[] = [];
    const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => { viaProxy.push(req.headers.get("authorization")); return new Response(JSON.stringify(body())); } });
    const direct: (string | null)[] = [];
    const adapter = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => { direct.push(req.headers.get("authorization")); return new Response(JSON.stringify(body())); } });
    const savedEnv = { HTTP_PROXY: process.env.HTTP_PROXY, http_proxy: process.env.http_proxy, NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
    try {
      process.env.HTTP_PROXY = process.env.http_proxy = `http://127.0.0.1:${proxy.port}`;
      delete process.env.NO_PROXY;
      delete process.env.no_proxy;
      for (const host of ["localhost", "127.0.0.1"]) {
        const r = await fetchSourceJson(`http://${host}:${adapter.port}/usage`, KEY);
        expect(r.ok).toBe(true);
      }
      expect(viaProxy).toEqual([]);
      expect(direct).toEqual([`Bearer ${KEY}`, `Bearer ${KEY}`]);
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      adapter.stop(true);
      proxy.stop(true);
    }
  });

  test("a real adapter on localhost is read with its key, and a redirect it makes to another origin is not followed", async () => {
    const seen: { path: string; auth: string | null }[] = [];
    const elsewhere = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => { seen.push({ path: "elsewhere", auth: req.headers.get("authorization") }); return new Response(JSON.stringify(body())); } });
    const adapter = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const u = new URL(req.url);
        seen.push({ path: u.pathname, auth: req.headers.get("authorization") });
        if (u.pathname === "/moved") return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${elsewhere.port}/usage` } });
        return new Response(JSON.stringify(body()), { headers: { "content-type": "application/json" } });
      },
    });
    try {
      setUsageSource("local", { url: `http://localhost:${adapter.port}/usage`, key: KEY, maps_to: { kind: "agent", id: "codex" } });
      setUsageSource("moved", { url: `http://127.0.0.1:${adapter.port}/moved`, key: KEY, maps_to: { kind: "agent", id: "codex" } });
      const out = await pollExternalUsage();
      expect(out.local!.accounts).toHaveLength(1);
      expect(out.moved).toMatchObject({ reason: "redirected to another origin, not followed" });
      expect(seen.filter((r) => r.path === "elsewhere")).toEqual([]);
      expect(seen.filter((r) => r.path !== "elsewhere").every((r) => r.auth === `Bearer ${KEY}`)).toBe(true);
    } finally {
      adapter.stop(true);
      elsewhere.stop(true);
    }
  });
});
