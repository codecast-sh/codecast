// /hook/statusline takes the rate-limit windows a running Claude session
// reports every turn (statuslineHook.ts) and folds them into the usage cache
// the heartbeat and auto-switch read. The route answers a hook that fires and
// forgets, so the properties that matter are: it always answers, a junk body
// changes nothing, an oversized body is refused before it is buffered, and a
// good one lands under the right account.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { handleStatusLinePost, sweepStatusLineStamps } from "./daemon.js";
import { readUsageCache } from "./ccAccounts.js";
import { STATUSLINE_STAMP_DIR } from "./statuslineHook.js";
import { codecastDirFollowsHome } from "./test-helpers/codecastDir.js";

codecastDirFollowsHome();

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "daemon.ts"), "utf8");

const SESSION_RESET = Math.floor(Date.now() / 1000) + 3_600;
const WEEKLY_RESET = SESSION_RESET + 7 * 86_400;
const payload = (session = 41, weekly = 62) => JSON.stringify({
  session_id: "f03e4098-8b2b-44e0-9370-de3b4fc2edd0",
  cost: { total_duration_ms: 17462 },
  rate_limits: {
    five_hour: { used_percentage: session, resets_at: SESSION_RESET },
    seven_day: { used_percentage: weekly, resets_at: WEEKLY_RESET },
  },
});
const PAYLOAD = payload();

let home: string;
let savedHome: string | undefined;
let server: http.Server;
let base: string;

async function post(query: string, body: string): Promise<number> {
  const res = await fetch(`${base}/hook/statusline${query}`, { method: "POST", body });
  await res.text();
  return res.status;
}

// The route answers before it writes, so Claude Code's status line is never
// waiting on a disk. Reads of the cache therefore have to wait for the write.
async function cacheSettles(session = 41, weekly = 62): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const snap = readUsageCache().accounts["uuid-acme"];
    if (snap?.source === "live-session" && snap.session?.percent === session && snap.weekly?.percent === weekly) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}

function seedUsage(): void {
  fs.writeFileSync(path.join(home, ".codecast", "cc-usage.json"), JSON.stringify({
    accounts: {
      "uuid-acme": {
        fetched_at: Date.now() - 1_000,
        session: { percent: 40, resets_at: SESSION_RESET * 1_000 },
        weekly: { percent: 61, resets_at: WEEKLY_RESET * 1_000 },
      },
    },
  }));
}

beforeEach(async () => {
  savedHome = process.env.HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "cc-statusline-route-"));
  process.env.HOME = home;
  fs.mkdirSync(path.join(home, ".codecast"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".codecast", "cc-accounts.json"),
    JSON.stringify({ profiles: { acme: { uuid: "uuid-acme", email: "u@x.com" } } }),
  );
  fs.writeFileSync(path.join(home, ".codecast", "cc-active.json"), JSON.stringify({ key: "uuid-active", since: 1 }));
  server = http.createServer((req, res) => handleStatusLinePost(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("/hook/statusline", () => {
  test("files a post under the account whose reset windows match", async () => {
    seedUsage();
    expect(await post("?account=acme", PAYLOAD)).toBe(200);
    await cacheSettles();
    const snap = readUsageCache().accounts["uuid-acme"];
    expect(snap?.session?.percent).toBe(41);
    expect(snap?.weekly?.percent).toBe(62);
    expect(snap?.source).toBe("live-session");
  });

  test("an unpinned session's post uses the reset windows instead of the active account", async () => {
    seedUsage();
    expect(await post("", PAYLOAD)).toBe(200);
    await cacheSettles();
    expect(readUsageCache().accounts["uuid-acme"]?.session?.percent).toBe(41);
    expect(readUsageCache().accounts["uuid-active"]).toBeUndefined();
  });

  test("a delayed post cannot reopen an exhausted account before its reset", async () => {
    seedUsage();
    expect(await post("?account=acme", payload(102, 62))).toBe(200);
    await cacheSettles(102, 62);
    expect(readUsageCache().accounts["uuid-acme"]?.session?.percent).toBe(102);
    expect(await post("?account=acme", payload(96, 63))).toBe(200);
    await cacheSettles(102, 63);
    const snap = readUsageCache().accounts["uuid-acme"];
    expect(snap?.session?.percent).toBe(102);
    expect(snap?.weekly?.percent).toBe(63);
  });

  // The hook cannot retry and does not read the answer, so nothing here may
  // throw out of the request — a payload it cannot use is simply dropped.
  test("answers and changes nothing for a body it cannot use", async () => {
    for (const body of ["", "not json", "{}", JSON.stringify({ rate_limits: null })]) {
      expect(await post("?account=acme", body), body).toBe(200);
    }
    // Nothing to wait for, and nothing may appear: settle a real post's worth
    // of event-loop turns first so a late write would be caught.
    await new Promise((r) => setTimeout(r, 200));
    expect(readUsageCache().accounts).toEqual({});
  });

  test("an account name that is not a profile name is dropped", async () => {
    expect(await post("?account=" + encodeURIComponent("../../etc"), PAYLOAD)).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    expect(readUsageCache().accounts).toEqual({});
  });

  test("refuses an oversized body instead of buffering it", async () => {
    const fat = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 1 } }, pad: "x".repeat(200_000) });
    const res = await fetch(`${base}/hook/statusline?account=acme`, { method: "POST", body: fat }).catch(() => null);
    expect(res === null || res.status === 413).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    expect(readUsageCache().accounts).toEqual({});
  });

  // /hook/status and /hook/statusline share a prefix. The method is what keeps
  // them apart, so the statusline branch has to be the specific one and it has
  // to come first.
  test("the statusline route is matched before /hook/status and only on POST", () => {
    const lineAt = src.indexOf('req.url?.startsWith(STATUSLINE_HOOK_PATH)');
    const statusAt = src.indexOf('req.url?.startsWith("/hook/status")');
    expect(lineAt).toBeGreaterThan(-1);
    expect(statusAt).toBeGreaterThan(lineAt);
    expect(src.slice(lineAt - 60, lineAt)).toContain('req.method === "POST"');
    expect(src.slice(statusAt - 60, statusAt)).toContain('req.method === "GET"');
  });
});

// The script's stamps moved out of $TMPDIR, where the system swept them, into
// ~/.codecast, where nothing does. One tiny file per session would otherwise
// stay forever on a machine that runs agents all day.
describe("stale statusline stamps", () => {
  test("the sweep takes the old ones, keeps the live ones, and follows no link", async () => {
    const dir = path.join(home, ".codecast", STATUSLINE_STAMP_DIR);
    fs.mkdirSync(dir, { recursive: true });
    const stale = path.join(dir, "stale");
    const live = path.join(dir, "live");
    const outside = path.join(home, "outside");
    fs.writeFileSync(stale, "1\n1\nold\n");
    fs.writeFileSync(live, "1\n1\nnow\n");
    fs.writeFileSync(outside, "precious");
    fs.symlinkSync(outside, path.join(dir, "link"));
    const old = Date.now() - 2 * 60 * 60 * 1000;
    fs.utimesSync(stale, old / 1000, old / 1000);

    await sweepStatusLineStamps(Date.now() - 60 * 60 * 1000);

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(live)).toBe(true);
    expect(fs.readFileSync(outside, "utf8")).toBe("precious");
  });
});
