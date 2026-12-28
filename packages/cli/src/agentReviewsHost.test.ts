import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rankAccounts, REVIEWS_DEFAULTS } from "./agentReviewsHost";

const NOW = Date.UTC(2026, 9, 21, 8, 41);
const HOUR = 3_600_000;
const cfg = { ...REVIEWS_DEFAULTS, slots: 18 };
const none = new Map<string, number>();

// Probed at 08:39, before the 5-hour window rolled at 08:40: that window is now unmeasured.
const rolled = (week: number) => ({
  fetched_at: NOW - 2 * 60_000,
  session: { percent: 40, resets_at: NOW - 60_000 },
  weekly: { percent: week, resets_at: NOW + 70 * HOUR },
});

test("a 5-hour window that rolled since the last probe does not hide a week at its stop", () => {
  expect(rankAccounts([{ name: "claude2", usage: rolled(85) }], cfg, none, none, NOW)).toEqual([]);
});

test("the same rollover on a week with room leaves the account open", () => {
  expect(rankAccounts([{ name: "fresh", usage: rolled(30) }], cfg, none, none, NOW)).toEqual(["fresh"]);
});

test("the profile this machine's sessions run on is never picked, even when the config names it", () => {
  expect(rankAccounts([{ name: "claude", active: true, usage: rolled(10) }], { ...cfg, accounts: ["claude"] }, none, none, NOW)).toEqual([]);
});

const windows = (session: number, week: number) => ({ fetched_at: NOW, session: { percent: session, resets_at: NOW + HOUR }, weekly: { percent: week, resets_at: NOW + 70 * HOUR } });

test("the week stops an account at 85%", () => {
  expect(rankAccounts([{ name: "a", usage: windows(10, 84) }, { name: "b", usage: windows(10, 85) }], cfg, none, none, NOW)).toEqual(["a"]);
});

test("the 5-hour window stops an account at 95%, not at the week's 85%", () => {
  expect(rankAccounts([{ name: "a", usage: windows(90, 20) }, { name: "b", usage: windows(95, 20) }], cfg, none, none, NOW)).toEqual(["a"]);
});

// The harness keeps only an allowlist of a session's env (prompt-dry-run.ts keepEnv). The judge's gateway variables
// must pass by name, or `./xrun` falls through to production, which the sandbox refuses (1 cause confirmed in 51, Nov 20).
test("a review session's env names the gateway's variables for the harness to pass, beside any already named", async () => {
  const { runEnv } = await import("./agentReviewsHost");
  const gateway = { XRUN_API_URL: "http://127.0.0.1:4100", XRUN_INTERNAL_KEY: "gateway" };
  const env = runEnv(gateway, "/opt/cast", { PATH: "/usr/bin", DRY_RUN_PASS_ENV: "STUB_URL" });
  expect(env.XRUN_API_URL).toBe("http://127.0.0.1:4100");
  expect(env.XRUN_INTERNAL_KEY).toBe("gateway");
  expect(env.DRY_RUN_PASS_ENV.split(",").sort()).toEqual(["STUB_URL", "XRUN_API_URL", "XRUN_INTERNAL_KEY"]);
  expect(env.PATH.startsWith("/opt/cast")).toBe(true);
  expect(runEnv({}, "/opt/cast", { PATH: "/usr/bin" }).DRY_RUN_PASS_ENV).toBeUndefined();
});

// The closed sandbox refuses every loopback port but the harness's own, so the gateway's port is passed as --allow-port
// (curl exit 7 from the judge's `./xrun`, Nov 20).
test("a review session may reach the gateway's loopback port, and only loopback ports", async () => {
  const { gatewayPorts } = await import("./agentReviewsHost");
  expect(gatewayPorts({ XRUN_API_URL: "http://127.0.0.1:4100", XRUN_INTERNAL_KEY: "gateway" })).toEqual([4100]);
  expect(gatewayPorts({ A: "http://localhost:5200/x", B: "http://127.0.0.1:5200" })).toEqual([5200]);
  expect(gatewayPorts({ XRUN_API_URL: "https://server-api.fly.dev", OTHER: "http://10.0.0.5:4100", K: "secret" })).toEqual([]);
});

// A moment's text waits in the queue, so the product is asked again as its review starts, through the judge's gateway.
test("a gateway that opens sessions is asked for each subject, and its refusal or silence starts nothing", async () => {
  const { gatewayFor, openSession, openSessions, ReviewRefused, SubjectFailed, stopGateways, gatewayPorts } = await import("./agentReviewsHost");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-"));
  fs.mkdirSync(path.join(root, ".codecast", "judges"), { recursive: true });
  const gateway = (name: string, body: string) => fs.writeFileSync(path.join(root, ".codecast", "judges", name), body);
  gateway("opens.ts", `
    const s = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
      const { subject } = await req.json();
      if (subject === "gone") return Response.json({ refused: "left out" });
      if (subject === "down") return Response.json({ error: "the product did not answer" }, { status: 502 });
      if (subject === "broken") return Response.json({ error: "no such contact" }, { status: 500 });
      return Response.json({ env: { APP_URL: "http://127.0.0.1:" + s.port + "/s/" + subject } });
    } });
    console.log(JSON.stringify({ env: { APP_URL: "http://127.0.0.1:" + s.port, KEY: "gateway" }, session: "http://127.0.0.1:" + s.port + "/session" }));`);
  gateway("plain.ts", `Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") }); console.log(JSON.stringify({ env: { KEY: "gateway" } }));`);
  try {
    const opens = await gatewayFor(root, "opens.ts", () => {});
    const env = await openSession(opens, "c_1");
    expect(env.APP_URL).toEndWith("/s/c_1");
    expect(env.KEY).toBe("gateway");
    expect(gatewayPorts(env)).toHaveLength(1);
    await expect(openSession(opens, "gone")).rejects.toThrow(new ReviewRefused("left out"));
    const down = await openSession(opens, "down").catch((err) => err);
    expect(down).not.toBeInstanceOf(ReviewRefused);
    expect(down.message).toContain("the product did not answer");
    // The product being away is not the subject's fault; an error about the subject is, and spends a try.
    expect(down).not.toBeInstanceOf(SubjectFailed);
    expect(await openSession(opens, "broken").catch((err) => err)).toBeInstanceOf(SubjectFailed);
    // One that opens no sessions gives every review the same env, as before.
    expect(await openSession(await gatewayFor(root, "plain.ts", () => {}), "c_1")).toEqual({ KEY: "gateway" });
    // Several are asked together and answered in order, and a gateway that does not start is tried once.
    gateway("slow.ts", `
      const s = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
        const { subject } = await req.json();
        await Bun.sleep(subject === "c_1" ? 600 : 500);
        return Response.json(subject === "gone" ? { refused: "left out" } : { env: { ABOUT: subject } });
      } });
      console.log(JSON.stringify({ env: {}, session: "http://127.0.0.1:" + s.port }));`);
    await openSessions([{ root, gateway: "slow.ts", subject: "c_0" }], () => {});
    const from = Date.now();
    const all = await openSessions([..."1234"].map((n) => ({ root, gateway: "slow.ts", subject: `c_${n}` })).concat({ root, gateway: "slow.ts", subject: "gone" }), () => {});
    expect(Date.now() - from).toBeLessThan(1500);
    expect(all.slice(0, 4)).toEqual([..."1234"].map((n) => ({ ABOUT: `c_${n}` })));
    expect(all[4]).toBeInstanceOf(ReviewRefused);
    const mixed = await openSessions([{ root, gateway: "none.ts", subject: "c_1" }, { root, subject: "c_2" }], () => {});
    expect(mixed[0]).toBeInstanceOf(Error);
    expect(mixed[1]).toEqual({});
  } finally {
    stopGateways();
    fs.rmSync(root, { recursive: true, force: true });
  }
  await expect(openSession({ env: {}, session: "http://127.0.0.1:9/session" }, "c_1")).rejects.toThrow();
}, 30_000);
