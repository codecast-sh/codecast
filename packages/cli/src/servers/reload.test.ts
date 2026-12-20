// servers.json read again while the daemon runs, and written by several
// processes at once. Real router, ledger and lanes over the recording HTTP
// layer, and real child processes for the lock.

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileAsync } from "../proc.js";
import { serversHarness, LAB, ME, WORK } from "../test-helpers/serversHarness.js";
import { routedSync } from "./boot.js";
import { startServerLanes } from "./lanes.js";
import { readServerStore, serversPath, writeServerStore } from "./store.js";
import type { Config } from "../config/types.js";

const h = serversHarness("servers-reload-");
const SESSION_W = "aaaaaaaa-0000-4000-8000-000000000001";
const SESSION_2 = "dddddddd-0000-4000-8000-000000000004";
const SESSION_3 = "eeeeeeee-0000-4000-8000-000000000005";

describe("a daemon that reads servers.json again when it changes", () => {
  test("a rule added while it runs governs the next new session, and the session pinned earlier never moves", async () => {
    const svc = h.boot(h.store({ rules: [{ path_prefix: "/w", server: "work" }] }));
    const first = await h.create(svc, SESSION_W, "/w/a");
    expect(h.drain()).toEqual([[WORK.url, "conversations:createConversation"]]);
    // The person adds a rule for /l and moves /w to the default, with the daemon running.
    writeServerStore(h.store({ rules: [{ path_prefix: "/l", server: "lab" }] }), h.dir);
    await h.create(svc, SESSION_2, "/l/b");
    await h.create(svc, SESSION_3, "/w/c");
    expect(h.drain()).toEqual([[LAB.url, "conversations:createConversation"], [ME.url, "conversations:createConversation"]]);
    h.seen.length = 0;
    await svc.updateTitle(first, "the first session is still the work server's");
    expect(h.drain()).toEqual([[WORK.url, "conversations:updateTitle"]]);
    expect(h.logs.some((l) => l.includes("servers.json changed"))).toBe(true);
  });

  test("a server signed in again, or removed, is used or refused from the next call", async () => {
    const svc = h.boot();
    const conv = await h.create(svc, SESSION_W, "/w/a");
    h.seen.length = 0;
    writeServerStore(h.store({ servers: { work: { url: WORK.url, auth_token: "tok-work-2", token_origin: WORK.url, user_id: WORK.user }, lab: { url: LAB.url, auth_token: LAB.token, token_origin: LAB.url } } }), h.dir);
    await svc.updateTitle(conv, "x");
    expect(h.seen.map((s) => [s.origin, s.args.api_token])).toEqual([[WORK.url, "tok-work-2"]]);
    writeServerStore({ servers: { lab: { url: LAB.url, auth_token: LAB.token, token_origin: LAB.url } }, rules: [] }, h.dir);
    h.seen.length = 0;
    await expect(svc.updateTitle(conv, "y")).rejects.toThrow(/server work is not configured/);
    expect(h.seen).toHaveLength(0);
  });

  test("a file broken while it runs holds the new sessions, keeps the pinned ones, and a fixed file frees them", async () => {
    const svc = h.boot(h.store(), { [SESSION_2]: "conv-d" });
    fs.writeFileSync(serversPath(h.dir), "{ torn");
    await expect(h.create(svc, SESSION_3, "/elsewhere")).rejects.toThrow(serversPath(h.dir));
    await svc.updateTitle("conv-d", "the default's session goes on");
    expect(h.drain()).toEqual([[ME.url, "conversations:updateTitle"]]);
    writeServerStore(h.store(), h.dir);
    await h.create(svc, SESSION_3, "/elsewhere");
    expect(h.drain()).toEqual([[ME.url, "conversations:createConversation"]]);
  });

  test("lanes follow it: an added server's starts, a removed one's stops, a changed sign-in restarts", async () => {
    h.boot(h.store({ servers: { work: { url: WORK.url, auth_token: WORK.token, token_origin: WORK.url, site_url: WORK.url, token_site: WORK.url, user_id: WORK.user } }, rules: [] }));
    const routed = routedSync()!;
    const subscribed: string[] = [];
    const unsubscribed: string[] = [];
    (routed as any).service = (name: string) => ({ getSubscriptionClient: () => ({ onUpdate: () => { subscribed.push(name); return () => { unsubscribed.push(name); }; } }) });
    const stop = startServerLanes({
      routed, machine: async () => ({ device_id: "d", boot_id: "b" }), defaultConfig: () => ({ convex_url: ME.url, auth_token: ME.token } as Config),
      execute: async () => {}, rules: () => routed.rules(), home: () => "/home/x", defaultUrl: () => ME.url, log: (l) => h.logs.push(l),
    });
    try {
      await Bun.sleep(20);
      expect(subscribed).toEqual(["work"]);
      writeServerStore(h.store({ rules: [] }), h.dir);
      routed.laneNames();
      await Bun.sleep(20);
      expect(subscribed.sort()).toEqual(["lab", "work"]);
      writeServerStore({ servers: { lab: { url: LAB.url, auth_token: LAB.token, token_origin: LAB.url, site_url: LAB.url, token_site: LAB.url, user_id: LAB.user } }, rules: [] }, h.dir);
      routed.laneNames();
      expect(unsubscribed).toEqual(["work"]);
      writeServerStore({ servers: { lab: { url: LAB.url, auth_token: "tok-lab-2", token_origin: LAB.url, user_id: LAB.user } }, rules: [] }, h.dir);
      routed.laneNames();
      await Bun.sleep(20);
      expect(unsubscribed).toEqual(["work", "lab"]);
      expect(subscribed.filter((n) => n === "lab")).toHaveLength(2);
    } finally {
      stop();
    }
    // Every beat went to its own server with its own token.
    for (const s of h.seen.filter((x) => x.path === "/cli/heartbeat")) {
      const own = s.origin === "https://work.example" ? WORK.token : s.origin === "https://lab.example" ? [LAB.token, "tok-lab-2"] : undefined;
      expect([own].flat()).toContain(s.args.api_token);
    }
  });

  test("a daemon that booted with one server notices the file appearing and restarts onto the router, once", async () => {
    let restarts = 0;
    const svc = h.boot(null, {}, { restart: () => { restarts++; }, watchMs: 10 });
    expect(routedSync()).toBeNull();
    await Bun.sleep(40);
    expect(restarts).toBe(0);
    writeServerStore(h.store(), h.dir);
    await Bun.sleep(60);
    expect(restarts).toBe(1);
    await Bun.sleep(40);
    expect(restarts).toBe(1);
    expect(svc).toBeDefined();
  });
});

describe("servers.json written by several processes at once", () => {
  const writer = path.join(import.meta.dir, "fixtures", "lockWriter.ts");
  const run = (...args: string[]) => execFileAsync(process.execPath, [writer, h.dir, ...args], { timeout: 60_000 });

  test("no edit is lost: eight `cast server add` and a heartbeat saving a team id all land", async () => {
    writeServerStore({ servers: { base: { url: "https://base.example", auth_token: "enc:B" } }, rules: [] }, h.dir, ME.url);
    const names = Array.from({ length: 8 }, (_, i) => `s${i}`);
    await Promise.all([...names.map((n) => run("add", n)), run("team", "base", "team-1")]);
    const read = readServerStore(h.dir, ME.url);
    expect(read.problems).toEqual([]);
    expect(Object.keys(read.servers).sort()).toEqual(["base", ...names].sort());
    expect(read.servers.base).toMatchObject({ team_id: "team-1", auth_token: "enc:B" });
  });

  test("an edit made while a sign-in is waiting on the server is kept, and the sign-in lands beside it", async () => {
    writeServerStore({ servers: { work: { url: WORK.url, site_url: WORK.url } }, rules: [] }, h.dir, ME.url);
    const { runLogin } = await import("./command.js");
    const out: string[] = [];
    await runLogin("work", "setup-token", {
      configDir: () => h.dir, defaultServer: () => ({ url: ME.url, locked: false }), cwd: () => "/", log: (l) => out.push(l), readStdin: () => "",
      login: () => ({
        deviceId: () => undefined,
        browser: async () => null,
        // While the exchange is in flight, another `cast server add` lands.
        fetch: async () => { await run("add", "other"); return { ok: true, status: 200, statusText: "ok", json: async () => ({ auth_token: "bearer-1", user_id: "u1" }) }; },
      }),
    });
    const read = readServerStore(h.dir, ME.url);
    expect(Object.keys(read.servers).sort()).toEqual(["other", "work"]);
    expect(read.servers.work.user_id).toBe("u1");
    expect(read.servers.work.auth_token).toBeDefined();
    expect(out.join("\n")).toContain("Signed in to server work");
  });
});
