import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkoutFor, rankAccounts, REVIEWS_DEFAULTS } from "./agentReviewsHost";
import { isolateCodecastDir } from "./test-helpers/codecastDir";
import { ownReservationIs } from "./test-helpers/ownReservation";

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
