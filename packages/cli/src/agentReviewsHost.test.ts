import { beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkoutFor, rankAccounts, REVIEWS_DEFAULTS } from "./agentReviewsHost";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { ownReservationIs } from "./test-helpers/ownReservation.js";

beforeEach(() => ownReservationIs(null));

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

/** A scratch repo with gateways, and the machine's state directories, for one test. */
async function onMachine(gateways: Record<string, string>, run: (root: string) => Promise<void>) {
  const { stopGateways } = await import("./agentReviewsHost");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "reviews-"));
  const before = { CODECAST_DIR: process.env.CODECAST_DIR, XDG_DATA_HOME: process.env.XDG_DATA_HOME };
  Object.assign(process.env, { CODECAST_DIR: path.join(root, "state"), XDG_DATA_HOME: path.join(root, "data") });
  fs.mkdirSync(path.join(root, ".codecast", "judges"), { recursive: true });
  for (const [name, body] of Object.entries(gateways)) fs.writeFileSync(path.join(root, ".codecast", "judges", name), body);
  try {
    await run(root);
  } finally {
    stopGateways();
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** A gateway that answers each subject with `answer`, a JS expression over `subject`. */
const asks = (answer: string, session = `"http://127.0.0.1:" + s.port`) => `
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { const { subject } = await req.json(); return Response.json(${answer}); } });
  console.log(JSON.stringify({ env: {}, session: ${session} }));`;

const claimOf = (review: string, moment: string, root: string, gateway?: string) => ({
  review, moment, subject: moment, source: "app", turns: ["CONVERSATION TEXT", "findings"] as [string, string], deadline: Date.now() + 60_000,
  judge: { name: review, version: "v", model: "m", root, agent: { tools: [], cwd: ".", max_turns: 1, timeout_ms: 60_000, ...(gateway ? { gateway } : {}) } },
});

test("one judge's refusal keeps every judge's review of that moment from starting, in either order", async () => {
  await onMachine({ "refuses.ts": asks(`subject === "mo-1" ? { refused: "left out" } : { env: { ABOUT: subject } }`), "allows.ts": asks(`{ env: { ABOUT: subject } }`) }, async (root) => {
    const { startClaims, heldRefusals } = await import("./agentReviewsHost");
    const batch = [claimOf("rv-1", "mo-1", root), claimOf("rv-2", "mo-1", root, "allows.ts"), claimOf("rv-3", "mo-1", root, "refuses.ts"), claimOf("rv-4", "mo-2", root, "refuses.ts"), claimOf("rv-5", "mo-2", root)];
    for (const claims of [batch, [...batch].reverse()]) {
      const events: string[] = [];
      const started = await startClaims(claims, {
        deviceId: "host-1", log: () => {},
        post: async (_route, body) => { events.push(`${body.refused ? "refused" : "done"} ${body.review}`); return { status: "cancelled" }; },
      }, { rootOf: () => root, start: async (c, session) => { if (session instanceof Error) throw session; events.push(`start ${c.review}`); return "a"; } });
      expect(started).toBe(2);
      // Told before anything starts, and only the other moment's reviews start.
      expect(events.slice(0, 3).sort()).toEqual(["refused rv-1", "refused rv-2", "refused rv-3"]);
      expect(events.slice(3).sort()).toEqual(["start rv-4", "start rv-5"]);
      expect(heldRefusals()).toEqual([]);
    }
  });
}, 60_000);

test("a refusal the server did not hear is kept without the conversation, sent again by the next pass, and starts nothing meanwhile", async () => {
  await onMachine({ "refuses.ts": asks(`{ refused: "left out" }`) }, async (root) => {
    const { startClaims, heldRefusals, tickReviews, reviewsDir } = await import("./agentReviewsHost");
    const sent: Record<string, unknown>[] = [];
    let down = true;
    const deps = { deviceId: "host-1", log: () => {}, post: async (route: string, body: Record<string, unknown>) => {
      if (down) throw new Error("fetch failed");
      sent.push({ route, ...body });
      return { status: "cancelled" };
    } };
    const o = { rootOf: () => root, start: async () => { throw new Error("must not start"); } };
    expect(await startClaims([claimOf("rv-1", "mo-1", root, "refuses.ts")], deps, o)).toBe(0);
    expect(heldRefusals()).toEqual([{ review: "rv-1", moment: "mo-1", error: "left out" }]);
    const files = fs.readdirSync(path.join(reviewsDir(), "refusals"));
    expect(files).toEqual(["rv-1.json"]);
    expect(fs.readFileSync(path.join(reviewsDir(), "refusals", files[0]!), "utf8")).not.toContain("CONVERSATION");
    // Another judge's review of the moment, with no gateway of its own, claimed while the server still has not heard.
    let ran = 0;
    expect(await startClaims([claimOf("rv-2", "mo-1", root)], deps, { ...o, start: async () => { ran++; return "a"; } })).toBe(0);
    expect(ran).toBe(0);
    // The next pass sends both, though this machine has no slots and no runs.
    down = false;
    expect(await tickReviews(deps)).toEqual({ handed: 0, started: 0, running: 0 });
    expect(sent).toEqual(["rv-1", "rv-2"].map((review) => ({ route: "/cli/reviews/done", device_id: "host-1", review, ok: false, refused: true, error: "left out" })));
    expect(heldRefusals()).toEqual([]);
    await tickReviews(deps);
    expect(sent).toHaveLength(2);
  });
}, 60_000);

test("a gateway that names its session wrongly, or answers with no real env, starts nothing", async () => {
  const { gatewayInfo, openSession, openSessions, ReviewRefused } = await import("./agentReviewsHost");
  expect(gatewayInfo({ env: { KEY: 1 } })).toEqual({ env: { KEY: "1" } });
  for (const session of ["", " ", "not an address", "file:///etc/x", null, 7, true, [], {}]) expect(() => gatewayInfo({ env: {}, session })).toThrow("no http address");
  for (const env of [[], "x", { A: {} }, { A: null }]) expect(() => gatewayInfo({ env, session: "http://127.0.0.1:1/s" })).toThrow("env");
  await onMachine({ "empty.ts": asks(`{ env: {} }`, `""`), "answers.ts": asks(`JSON.parse(subject)`) }, async (root) => {
    const [empty] = await openSessions([{ root, gateway: "empty.ts", subject: "c_1" }], () => {});
    expect((empty as Error).message).toContain("no http address");
    const { gatewayFor } = await import("./agentReviewsHost");
    const info = await gatewayFor(root, "answers.ts", () => {});
    for (const answer of [{ env: [] }, { env: ["a"] }, { env: "x" }, { env: { A: { b: 1 } } }, {}, [], { env: { A: "1" }, refused: true }, { env: { A: "1" }, refused: null }]) {
      const got = await openSession(info, JSON.stringify(answer)).catch((err) => err);
      expect(got).toBeInstanceOf(Error);
      expect(got).not.toBeInstanceOf(ReviewRefused);
    }
    expect(await openSession(info, JSON.stringify({ env: { A: 1 } }))).toEqual({ A: "1" });
    // The empty string itself never stands for "no session".
    await expect(openSession({ env: {}, session: "" }, "c_1")).rejects.toThrow();
  });
}, 60_000);

// A run's old checkout is what the review read. On a held machine it stays, and the next review works in its own.
test.each([
  ["its host", JSON.stringify({ hold: { host: "kept" } }), null],
  ["a list that cannot be read", "{ not json", null],
  ["the machine's records label", null, "records, until further notice"],
  ["a reservation never read", null, "unread"],
  ["nothing", null, null],
] as const)("an old review checkout, held by %s", async (what, list, label) => {
  const state = isolateCodecastDir();
  const data = process.env.XDG_DATA_HOME; // where the review checkouts are
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-checkouts-"));
  process.env.XDG_DATA_HOME = path.join(dir, "data");
  const root = path.join(dir, "app");
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf-8" }).trim();
  const next = () => { git("commit", "-q", "--allow-empty", "-m", "next"); git("update-ref", "refs/remotes/origin/main", "HEAD"); git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"); };
  const said: string[] = [];
  const checkout = () => checkoutFor(root, new Set(), Date.now(), (l) => said.push(l));
  try {
    execFileSync("git", ["init", "-q", "-b", "main", root]);
    next();
    const old = await checkout();
    fs.writeFileSync(path.join(old, "left-by-a-review.txt"), "notes");
    if (list) fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "host-trees.json"), list);
    ownReservationIs(label);
    next();
    const newer = await checkout();
    await checkout();
    expect(newer).not.toBe(old);
    expect(fs.existsSync(path.join(newer, ".git"))).toBe(true);
    const held = what !== "nothing";
    expect(fs.existsSync(path.join(old, "left-by-a-review.txt"))).toBe(held);
    expect(git("worktree", "list").includes(old)).toBe(held);
    expect(said).toEqual(held ? [expect.stringContaining(`the old checkout ${old} stays: `)] : []);
  } finally {
    if (data === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = data;
    state.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
