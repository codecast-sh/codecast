import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { PRIORITIES_CONTEXT } from "@codecast/shared/contracts/priorities";
import fs from "fs";
import os from "os";
import path from "path";
import {
  buildStableContext,
  prepareLaunchStableContext,
  runStableContextServed,
  refreshStableCache,
  warmStableCaches,
  writeStableBlock,
  whereForNewSession,
  prioritiesContextOf,
  STABLE_CONTEXT_BUDGET,
  ensureStableHookForLaunch,
  installStableHookCodex,
  installStableHookCursor,
  installStableHookOpencode,
  recordStableContext,
  removeStableHook,
  removeStableHookCodex,
  removeStableHookCursor,
  removeStableHookOpencode,
  STABLE_FEED_HOOK,
} from "./stableContext";
import { codecastDirFollowsHome } from "./test-helpers/codecastDir.js";
import { stableHooks } from "./test-helpers/stableHooks.js";

codecastDirFollowsHome();
const originalFetch = globalThis.fetch;
const originalHome = process.env.HOME;
let scratchHome: string | undefined;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (scratchHome) {
    fs.rmSync(scratchHome, { recursive: true, force: true });
    scratchHome = undefined;
  }
});

describe("stable-context recording", () => {
  test("posts the exact injected snapshot to the stable-context endpoint", async () => {
    let requestUrl = "";
    let requestBody: Record<string, unknown> = {};
    globalThis.fetch = (async (input, init) => {
      requestUrl = String(input);
      requestBody = JSON.parse(String(init?.body));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    await recordStableContext({
      auth_token: "secret",
      convex_url: "https://example.cloud",
    }, {
      conversation_id: "conversations123",
      data: {
        mode: "solo",
        injected_at: 123,
        items: [{ id: "conversations456", title: "Prior work" }],
      },
    });

    expect(requestUrl).toBe("https://example.site/cli/stable-context");
    expect(requestBody).toEqual({
      api_token: "secret",
      conversation_id: "conversations123",
      data: JSON.stringify({
        mode: "solo",
        injected_at: 123,
        items: [{ id: "conversations456", title: "Prior work" }],
      }),
    });
  });

  test("leads with where the session sits in the org, asked for by the session being started", async () => {
    const asked: Record<string, any> = {};
    const where = {
      workspace: { kind: "team", id: "t1", name: "Acme" },
      session: { short_id: "jx1", title: "Sitemap fix", person: "Dev", lead: null },
      work: { task: null, plan: null, project: null },
      seat: { how: "none", handles: [] },
      card: null,
      chain: [],
      roles: [{ handle: "growth", name: "Growth lead", reports_to: "Dev", scope: ["Growth"], whole_workspace: false, seat: false }],
      people: [{ name: "Dev", role: "admin", is_me: true }],
    };
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      asked[url] = JSON.parse(String(init?.body));
      return new Response(JSON.stringify(url.endsWith("/cli/org/where") ? where : { conversations: [] }), { status: 200 });
    }) as typeof fetch;

    const built = await buildStableContext({ auth_token: "secret", convex_url: "https://example.cloud" }, { mode: "team", global: false, cwd: "/repo", session: "conversations123" });

    // The folder rides along: a session not synced yet reads its folder's org, never the active team's.
    expect(asked["https://example.site/cli/org/where"]).toEqual({ api_token: "secret", session: "conversations123", cwd: "/repo" });
    // The org leads; the pool's one <flows> line (flows.md FL7) may sit between it and the feed.
    expect(built!.text).toMatch(/^<org-context workspace="Acme">[\s\S]*<\/org-context>\n\n(<flows>[^\n]*<\/flows>\n\n)?<stable-context mode="team">/);
    expect(built!.text).toContain("@growth Growth lead · reports to Dev · looks after Growth");
    expect(built!.data).toMatchObject({ org: true, bytes: Buffer.byteLength(built!.text) });
  });

  test("leaves the org out when the workspace has none", async () => {
    globalThis.fetch = (async (input) =>
      new Response(String(input).endsWith("/cli/org/where") ? "null" : JSON.stringify({ conversations: [] }), { status: 200 })) as typeof fetch;
    const built = await buildStableContext({ auth_token: "secret", convex_url: "https://example.cloud" }, { mode: "solo", global: false, cwd: "/repo" });
    expect(built!.text.endsWith("</stable-context>")).toBe(true);
    expect(built!.data.org).toBe(false);
  });

  test("fits the hook budget by dropping the oldest feed cards, never the mods' instructions", async () => {
    const conversations = Array.from({ length: 15 }, (_, i) => ({
      id: `conversation${i}`, title: `Card ${i}`, updated_at: Date.now() - i * 60_000, message_count: 40,
      preview: Array.from({ length: 4 }, (_, j) => ({ line: j + 1, role: j % 2 ? "assistant" : "user", content: "x".repeat(300) })),
    }));
    const mods = [{ name: "acme", title: "Acme", agents: "Name Acme rows by id. ".repeat(40), fences: [], objects: [{ prefix: "contact", title: "Contact", fields: [], external: true }] }];
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.endsWith("/cli/mods/guide")) return new Response(JSON.stringify({ mods }), { status: 200 });
      if (url.endsWith("/cli/org/where")) return new Response("null", { status: 200 });
      return new Response(JSON.stringify({ conversations }), { status: 200 });
    }) as typeof fetch;
    const built = await buildStableContext({ auth_token: "secret", convex_url: "https://example.cloud" }, { mode: "team", global: false, cwd: "/repo" });
    expect(Buffer.byteLength(built!.text)).toBeLessThanOrEqual(STABLE_CONTEXT_BUDGET);
    expect(built!.text.startsWith("<mods>")).toBe(true);
    expect(built!.text).toContain("contact-<id>");
    expect(built!.data.items.length).toBeGreaterThan(0);
    expect(built!.data.items.length).toBeLessThan(15);
  });

  test("does not make an unkeyed recording request", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    await recordStableContext({
      auth_token: "secret",
      convex_url: "https://example.cloud",
    }, {
      data: { mode: "team", injected_at: 123, items: [] },
    });

    expect(calls).toBe(0);
  });
});

describe("stable-context at session start", () => {
  const config = { auth_token: "secret", convex_url: "https://example.cloud" };
  const where = {
    workspace: { kind: "team" as const, id: "t1", name: "Acme" },
    session: { short_id: "jx7aaaa", title: "Old session", person: "Dev", lead: { short_id: "jx7bbbb", title: "Lead" } },
    work: { task: { short_id: "ct-1", title: "Task" }, plan: null, project: null },
    seat: { how: "owner" as const, handles: ["growth"] },
    card: null,
    chain: ["Dev"],
    roles: [{ handle: "growth", name: "Growth lead", reports_to: "Dev", scope: ["Growth"], whole_workspace: false, seat: true }],
    people: [{ name: "Dev", role: "admin", is_me: true }],
  };
  const conversations = [{ id: "conversation1", title: "Prior work", updated_at: Date.now(), message_count: 3, preview: [] }];
  const serve = (fail: string[] = []) => (async (input: unknown) => {
    const url = String(input);
    if (fail.some((f) => url.endsWith(f))) return new Response("{}", { status: 500 });
    if (url.endsWith("/cli/org/where")) return new Response(JSON.stringify(where), { status: 200 });
    if (url.endsWith("/cli/mods/guide")) return new Response("{}", { status: 200 });
    if (url.endsWith("/cli/teams/projects")) return new Response(JSON.stringify({ projects: [] }), { status: 200 });
    if (url.endsWith("/cli/workflows/pool")) return new Response(JSON.stringify({ flows: [] }), { status: 200 });
    return new Response(JSON.stringify({ conversations }), { status: 200 });
  }) as typeof fetch;
  const scratch = () => (scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), "stable-cache-")));

  test("identical refreshes and launches leave every published file in place", async () => {
    const cacheDir = scratch();
    globalThis.fetch = serve();
    const opts = { mode: "team" as const, global: false, cwd: "/repo", session: "jx7example", cacheDir };
    await refreshStableCache(config, opts);
    await prepareLaunchStableContext(config, opts);
    const files = () => fs.readdirSync(cacheDir).filter(name => !name.endsWith(".refreshed")).sort().map(name => [name, fs.statSync(path.join(cacheDir, name)).ino]);
    const first = files();
    expect(first).toHaveLength(7);
    for (const file of fs.readdirSync(cacheDir)) fs.utimesSync(path.join(cacheDir, file), 1, 1);
    await refreshStableCache(config, opts);
    await prepareLaunchStableContext(config, opts);
    expect(files()).toEqual(first);
    for (const file of fs.readdirSync(cacheDir)) {
      expect(fs.statSync(path.join(cacheDir, file)).mtimeMs).toBeGreaterThan(1000);
    }
    const block = await buildStableContext(config, { ...opts, start: { budgetMs: 0, source: "startup" } });
    expect(block?.text).toContain("Spawned by: jx7bbbb Lead");
  }, 30_000);

  test("overlapping writes publish in order and a failed rename keeps the last complete block", async () => {
    const file = path.join(scratch(), "rules.md");
    await Promise.all(["first", "second", "last"].map(text => writeStableBlock(file, text)));
    expect(fs.readFileSync(file, "utf8")).toBe("last");
    const rename = fs.promises.rename;
    try {
      fs.promises.rename = async (from, to) => {
        if (to === file) throw new Error("disk unavailable");
        return rename(from, to);
      };
      await expect(writeStableBlock(file, "never published")).rejects.toThrow("disk unavailable");
    } finally { fs.promises.rename = rename; }
    expect(fs.readFileSync(file, "utf8")).toBe("last");
    expect(fs.readdirSync(path.dirname(file))).toEqual(["rules.md"]);
  }, 30_000);

  test("a slow launch rename yields to the loop and exposes only complete blocks", async () => {
    const cacheDir = scratch();
    const opts = { mode: "team" as const, global: false, cwd: "/repo", session: "jx7example", cacheDir };
    const file = path.join(cacheDir, "rendered-rest-jx7example.txt");
    fs.writeFileSync(file, "previous");
    globalThis.fetch = serve();
    const rename = fs.promises.rename;
    const sync = fs.renameSync;
    const blocking: string[] = [];
    let during = "";
    try {
      fs.renameSync = (from, to) => {
        if (String(to).startsWith(cacheDir)) blocking.push(path.basename(String(to)));
        return sync(from, to);
      };
      fs.promises.rename = async (from, to) => {
        if (to === file) {
          await new Promise<void>(resolve => setTimeout(resolve, 10));
          during = await fs.promises.readFile(file, "utf8");
        }
        return rename(from, to);
      };
      await prepareLaunchStableContext(config, opts);
    } finally {
      fs.renameSync = sync;
      fs.promises.rename = rename;
    }
    expect(blocking).toEqual([]);
    expect(during).toBe("previous");
    expect(fs.readFileSync(file, "utf8")).toContain("Prior work");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(cacheDir).some(n => n.endsWith(".tmp"))).toBe(false);
  }, 30_000);

  test("a warm cache renders with no network call, the org filled in for the new session", async () => {
    const cacheDir = scratch();
    globalThis.fetch = serve();
    await refreshStableCache(config, { mode: "team", global: false, cwd: "/repo", cacheDir });
    globalThis.fetch = (async () => { throw new Error("no network at session start"); }) as unknown as typeof fetch;
    const built = await buildStableContext(config, { mode: "team", global: false, cwd: "/repo", session: "jx7cccccccccccccccc", cacheDir, start: { budgetMs: 1500, source: "startup" } });
    expect(built!.stale).toBe(true);
    expect(built!.text).toContain("This session: jx7cccc, Dev's session");
    expect(built!.text).toContain("Working on: no task or plan is bound to this session yet.");
    expect(built!.text).not.toContain("Spawned by");
    expect(built!.text).toContain("Prior work");
  });

  test("a session's own org read, made while it was starting, wins over the filled one", async () => {
    const cacheDir = scratch();
    globalThis.fetch = serve();
    await refreshStableCache(config, { mode: "team", global: false, cwd: "/repo", cacheDir, session: "jx7aaaaaaaaaaaaaaaaa" });
    globalThis.fetch = (async () => { throw new Error("no network at session start"); }) as unknown as typeof fetch;
    const built = await buildStableContext(config, { mode: "team", global: false, cwd: "/repo", session: "jx7aaaaaaaaaaaaaaaaa", cacheDir, start: { budgetMs: 1500, source: "startup" } });
    expect(built!.text).toContain("Spawned by: jx7bbbb Lead");
  });

  test("a cold start prints the lead blocks when the feed fails", async () => {
    const cacheDir = scratch();
    globalThis.fetch = serve(["/cli/feed"]);
    const built = await buildStableContext(config, { mode: "team", global: false, cwd: "/repo", cacheDir, start: { budgetMs: 1500, source: "startup" } });
    expect(built!.text).toContain("<org-context");
    expect(built!.text).not.toContain("<stable-context");
    expect(built!.stale).toBe(true);
  });

  test("overlapping warmer passes share admission and release it after failure", async () => {
    const cacheDir = scratch();
    const original = fs.promises.readdir;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const read = spyOn(fs.promises, "readdir").mockImplementation(async () => {
      await gate;
      throw new Error("injected read failure");
    });
    try {
      const first = warmStableCaches(null, cacheDir);
      for (let i = 0; i < 100; i++) {
        expect(await warmStableCaches(null, cacheDir)).toBe(0);
      }
      expect(read).toHaveBeenCalledTimes(1);
      release();
      expect(await first).toBe(0);
    } finally {
      release();
      read.mockRestore();
    }
    expect(fs.promises.readdir).toBe(original);
    expect(await warmStableCaches(null, cacheDir)).toBe(0);
  });

  test("the warmer refreshes only folders that exist and were used lately, and drops removed ones", async () => {
    const cacheDir = scratch();
    const live = fs.mkdtempSync(path.join(cacheDir, "live-"));
    const idle = fs.mkdtempSync(path.join(cacheDir, "idle-"));
    const removed = path.join(cacheDir, "removed");
    fs.mkdirSync(removed);
    globalThis.fetch = serve();
    setSystemTime(Date.now() - 11 * 60_000);
    try {
      for (const cwd of [live, idle, removed]) await refreshStableCache(config, { mode: "team", global: false, cwd, cacheDir });
    } finally { setSystemTime(); }
    fs.rmSync(removed, { recursive: true });
    const files = () => fs.readdirSync(cacheDir).filter((n) => /^[0-9a-f]{32}\.json$/.test(n));
    const cwdOf = (n: string) => JSON.parse(fs.readFileSync(path.join(cacheDir, n), "utf8")).opts.cwd as string;
    const now = Date.now();
    const liveFile = path.join(cacheDir, files().find((n) => cwdOf(n) === live)!);
    const before = fs.statSync(liveFile);
    const idleFile = path.join(cacheDir, files().find((n) => cwdOf(n) === idle)!);
    const sevenHoursAgo = new Date(now - 7 * 60 * 60_000);
    fs.utimesSync(idleFile, sevenHoursAgo, sevenHoursAgo);
    const asked: string[] = [];
    const inner = serve();
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => { asked.push(String(input)); return inner(input as string, init); }) as typeof fetch;
    for (let i = 0; i < 100; i++) {
      expect(await warmStableCaches(config, cacheDir, now, () => 8)).toBe(0);
    }
    expect(asked).toHaveLength(0);
    expect(files().map(cwdOf).sort()).toEqual([idle, live].sort());
    expect(await warmStableCaches(config, cacheDir, now, () => 1)).toBe(1);
    const calls = asked.length;
    expect(await warmStableCaches(config, cacheDir, now + 60_000, () => 1)).toBe(0);
    expect(asked).toHaveLength(calls);
    expect(files().map(cwdOf).sort()).toEqual([idle, live].sort());
    expect(fs.statSync(liveFile).mtimeMs).toBe(before.mtimeMs);
    expect(fs.statSync(liveFile).ino).toBe(before.ino);
    expect(asked.some((u) => u.endsWith("/cli/org/where"))).toBe(true);
    fs.utimesSync(liveFile + ".refreshed", 1, 1);
    await refreshStableCache(config, { mode: "team", global: false, cwd: live, cacheDir });
    expect(await warmStableCaches(config, cacheDir, now + 60_000, () => 1)).toBe(0);
    fs.rmSync(live, { recursive: true });
    expect(await warmStableCaches(config, cacheDir, now + 60_000, () => 1)).toBe(0);
    expect(fs.existsSync(liveFile + ".refreshed")).toBe(false);
  });

  test("a workspace with priorities on says how to act on the person's own, with or without roles", async () => {
    const roleless = { ...where, roles: [], seat: { how: "none" as const, handles: [] }, priorities: true };
    for (const [w, org, priorities] of [[roleless, false, true], [{ ...where, priorities: true }, true, true], [where, true, false]] as const) {
      globalThis.fetch = (async (input: unknown, init?: RequestInit) =>
        String(input).endsWith("/cli/org/where") ? new Response(JSON.stringify(w), { status: 200 }) : serve()(input as any, init)) as typeof fetch;
      const built = await buildStableContext(config, { mode: "team", global: false, cwd: "/repo", cacheDir: scratch() });
      expect(built!.text.includes("<org-context")).toBe(org);
      expect(built!.text.includes(PRIORITIES_CONTEXT)).toBe(priorities);
    }
  });

  test("the server's <priorities> text, built for the session's owner, wins over the compiled one; without it the compiled text stays", async () => {
    const own = "<priorities>\n- pri-7: Ship the beta\n</priorities>";
    for (const [w, want, not] of [[{ ...where, priorities: true, priorities_context: own }, own, PRIORITIES_CONTEXT], [{ ...where, priorities: true }, PRIORITIES_CONTEXT, own]] as const) {
      globalThis.fetch = (async (input: unknown, init?: RequestInit) =>
        String(input).endsWith("/cli/org/where") ? new Response(JSON.stringify(w), { status: 200 }) : serve()(input as any, init)) as typeof fetch;
      const built = await buildStableContext(config, { mode: "team", global: false, cwd: "/repo", cacheDir: scratch() });
      expect(built!.text).toContain(want);
      expect(built!.text).not.toContain(not);
    }
  });

  test("a new session reuses a cached <priorities> text only when it was built for the caller", () => {
    const own = "<priorities>\n- pri-7: Ship the beta\n</priorities>";
    expect(prioritiesContextOf(whereForNewSession({ ...where, priorities: true, priorities_context: own }, "jx7cccccccccccccccc", true))).toBe(own);
    expect(prioritiesContextOf(whereForNewSession({ ...where, priorities: true, priorities_context: own, priorities_context_for_other: true }, "jx7cccccccccccccccc", true))).toBe(PRIORITIES_CONTEXT);
  });

  test("the folder's cached <priorities> text speaks only for the caller's own terminal start; a launch or resume without its own read gets today's text", async () => {
    const own = "<priorities>\n- pri-7: Ship the beta\n</priorities>";
    const cacheDir = scratch();
    globalThis.fetch = (async (input: unknown, init?: RequestInit) =>
      String(input).endsWith("/cli/org/where") ? new Response(JSON.stringify({ ...where, priorities: true, priorities_context: own }), { status: 200 }) : serve()(input as any, init)) as typeof fetch;
    await refreshStableCache(config, { mode: "team", global: false, cwd: "/repo", cacheDir });
    // The session's own read fails: only the cache can answer.
    globalThis.fetch = serve(["/cli/org/where", "/cli/feed"]);
    const start = (s: { source: string; launched?: boolean }) =>
      buildStableContext(config, { mode: "team", global: false, cwd: "/repo", session: "jx7ffffffffffffffff", cacheDir, start: { budgetMs: 200, ...s } });
    expect((await start({ source: "startup" }))!.text).toContain(own);
    for (const s of [{ source: "startup", launched: true }, { source: "resume" }, { source: "resume", launched: true }]) {
      const text = (await start(s))!.text;
      expect(text).not.toContain("pri-7");
      expect(text).toContain(PRIORITIES_CONTEXT);
    }
  });

  test("a failed read keeps the cached copy", async () => {
    const cacheDir = scratch();
    globalThis.fetch = serve();
    await refreshStableCache(config, { mode: "team", global: false, cwd: "/repo", cacheDir });
    globalThis.fetch = serve(["/cli/feed"]);
    const reads = await refreshStableCache(config, { mode: "team", global: false, cwd: "/repo", cacheDir });
    expect(reads!.feed.conversations[0].title).toBe("Prior work");
  });

  test("a launch's block is rendered ahead and the hook prints it once with no process to start", async () => {
    const home = scratch();
    const { cacheDir, run } = stableHooks(home);
    globalThis.fetch = serve();
    await prepareLaunchStableContext(config, { mode: "team", global: false, cwd: "/repo", session: "jx7dddddddddddddddd", cacheDir });
    const env = { CODECAST_STABLE_MODE: "team", CODECAST_CONVERSATION_ID: "jx7dddddddddddddddd" };
    const first = await run({}, env);
    expect(first.org).toContain("Spawned by: jx7bbbb Lead");
    expect(first.rest).toContain("Prior work");
    expect((await run({}, env)).all).toBe("");
  });

  test("a terminal start prints its folder's block from the script; resumes and exclusions take the full path", async () => {
    const home = scratch();
    const { cacheDir, ccDir, run } = stableHooks(home);
    fs.mkdirSync(ccDir, { recursive: true });
    fs.writeFileSync(path.join(ccDir, "config.json"), JSON.stringify({ stable_mode: "team", stable_global: false }, null, 2));
    globalThis.fetch = serve();
    await refreshStableCache(config, { mode: "team", global: false, cwd: "/repo", cacheDir });
    const block = await run({ session_id: "0b7e2f3c-1111-2222-3333-444455556666", cwd: "/repo", source: "startup" });
    expect(block.org).toContain("<org-context workspace=\"Acme\">");
    expect(block.rest).toContain("Prior work");
    expect(block.all).not.toContain("This session:");
    expect(await run({ session_id: "0b7e2f3c-1111-2222-3333-444455556666", cwd: "/repo", source: "startup" })).toEqual(block);
    expect((await run({ session_id: "s1", cwd: "/repo", source: "resume" })).all).toBe("");
    expect((await run({ session_id: "s1", cwd: "/repo", source: "startup" }, { CODECAST_STABLE_EXCLUDE: "conversation1" })).all).toBe("");
    expect((await run({ session_id: "s1", cwd: "/elsewhere", source: "startup" })).all).toBe("");
  });

  test("a served folder block is recorded against the session that got it", async () => {
    const cacheDir = scratch();
    globalThis.fetch = serve();
    await refreshStableCache(config, { mode: "team", global: false, cwd: "/repo", cacheDir });
    const key = fs.readdirSync(cacheDir).find((n) => n.startsWith("rendered-dir-") && n.endsWith(".json"))!.slice("rendered-dir-".length, -".json".length);
    const recorded: any[] = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith("/cli/stable-context")) recorded.push(JSON.parse(String(init?.body)));
      return serve()(input as any, init);
    }) as typeof fetch;
    await runStableContextServed(config, key, "0b7e2f3c-1111-2222-3333-444455556666", cacheDir);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].session_id).toBe("0b7e2f3c-1111-2222-3333-444455556666");
    expect(JSON.parse(recorded[0].data).items[0].title).toBe("Prior work");
  });

  const projectContext = {
    id: "k1", short_id: "pj-t1", title: "Checkout", goal: null, success_metrics: [], instructions: "Use bun.",
    memory: [{ id: "d1", title: "Fact A", gist: "Alpha." }], memory_more: 0, main_session: { short_id: "jx7eeee", title: "Main" }, is_main: true,
  };
  const roleless = { ...where, roles: [], seat: { how: "none" as const, handles: [] }, project_context: projectContext };

  test("a session launched in a project gets its project block, in a workspace with no roles", async () => {
    const home = scratch();
    const { cacheDir, run } = stableHooks(home);
    globalThis.fetch = (async (input: unknown, init?: RequestInit) =>
      String(input).endsWith("/cli/org/where") ? new Response(JSON.stringify(roleless), { status: 200 }) : serve()(input as any, init)) as typeof fetch;
    await prepareLaunchStableContext(config, { mode: "team", global: false, cwd: "/repo", session: "jx7eeeeeeeeeeeeeeee", cacheDir });
    const { org, rest: out } = await run({}, { CODECAST_STABLE_MODE: "team", CODECAST_CONVERSATION_ID: "jx7eeeeeeeeeeeeeeee" });
    expect(org.trim()).toBe("");
    expect(out).toMatch(/^<project-context-[0-9a-f]{8} project="pj-t1">/);
    expect(out).toContain("Use bun.");
    expect(out).toContain("d1 Fact A: Alpha.");
    expect(out).toContain("Before building");
    expect(out).toContain("Prior work");
  });

  test("after compaction the project block is left to the task context hook", async () => {
    const cacheDir = scratch();
    globalThis.fetch = (async (input: unknown, init?: RequestInit) =>
      String(input).endsWith("/cli/org/where") ? new Response(JSON.stringify(roleless), { status: 200 }) : serve()(input as any, init)) as typeof fetch;
    const built = await buildStableContext(config, { mode: "team", global: false, cwd: "/repo", session: "jx7eeeeeeeeeeeeeeee", cacheDir, start: { budgetMs: 1500, source: "compact" } });
    expect(built!.text).not.toContain("<project-context");
  });

  test("a resumed or compacted session reads how it talks now, not what its start kept", async () => {
    const session = "jx7eeeeeeeeeeeeeeee";
    const say = "<clean-chat>\nsay it\n</clean-chat>";
    // null: a workspace with nothing to say of its org answers so once clean chat is off.
    const answering = (talk: string | undefined | null, down = false) => (async (input: unknown, init?: RequestInit) =>
      // Flows off: the line that names them reads git for every block, and nothing here is about it.
      String(input).endsWith("/cli/workflows/pool") ? new Response(JSON.stringify({ flows: [], flows_on: false }), { status: 200 })
        : !String(input).endsWith("/cli/org/where") ? serve()(input as any, init)
        : down ? new Response("{}", { status: 500 }) : new Response(JSON.stringify(talk === null ? null : { ...where, talk_context: talk }), { status: 200 })) as typeof fetch;
    const opts = { mode: "team" as const, global: false, cwd: "/repo", session };
    for (const source of ["compact", "resume"]) {
      for (const [before, after] of [[say, undefined], [say, null], [undefined, say]]) {
        const cacheDir = scratch();
        globalThis.fetch = answering(before);
        await refreshStableCache(config, { ...opts, cacheDir });
        const build = async () => (await buildStableContext(config, { ...opts, cacheDir, start: { budgetMs: 1500, source } }))!.text.includes("<clean-chat>");
        // Unreachable, the read kept from its start still answers.
        globalThis.fetch = answering(after, true);
        expect(await build()).toBe(!!before);
        globalThis.fetch = answering(after);
        expect(await build()).toBe(!!after);
        fs.rmSync(cacheDir, { recursive: true, force: true });
      }
    }
  }, 30_000);

  test("long instructions beside a big org still fit the hook budget", async () => {
    const cacheDir = scratch();
    const big = { ...where, roles: Array.from({ length: 20 }, (_, i) => ({ ...where.roles[0], handle: `role${i}`, name: `A long role name number ${i}`, scope: ["Area one", "Area two", "Area three"] })),
      project_context: { ...projectContext, instructions: "Rule. ".repeat(3000) } };
    globalThis.fetch = (async (input: unknown, init?: RequestInit) =>
      String(input).endsWith("/cli/org/where") ? new Response(JSON.stringify(big), { status: 200 }) : serve()(input as any, init)) as typeof fetch;
    const built = await buildStableContext(config, { mode: "team", global: false, cwd: "/repo", session: "jx7eeeeeeeeeeeeeeee", cacheDir, start: { budgetMs: 1500, source: "startup" } });
    expect(Buffer.byteLength(built!.text)).toBeLessThanOrEqual(STABLE_CONTEXT_BUDGET);
    expect(built!.text).toContain("The rest: cast project show pj-t1");
    expect(built!.text).toContain("<org-context");
  });

  test("the filled org keeps the workspace and drops what belonged to the other session", () => {
    const filled = whereForNewSession(where, "a1b2c3d4-0000-0000-0000-000000000000");
    expect(filled.session).toBeNull();
    expect(filled.seat).toEqual({ how: "none", handles: [] });
    expect(filled.roles[0].seat).toBe(false);
    expect(filled.people).toEqual(where.people);
    expect(whereForNewSession({ ...where, project_context: projectContext } as any).project_context).toBeNull();
    expect(whereForNewSession({ ...where, talk_context: "<clean-chat>say</clean-chat>" }).talk_context).toBeUndefined();
  });
});

describe("stable-context SessionStart hook", () => {
  test("an explicit Claude Team/Solo opt-in installs a usable hook on an off-by-default machine", () => {
    scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-stable-context-"));
    process.env.HOME = scratchHome;
    const claudeDir = path.join(scratchHome, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(claudeDir, "settings.json"), JSON.stringify({
      hooks: {
        SessionStart: [{
          matcher: "",
          hooks: [{ type: "command", command: "/tmp/keep-me.sh" }],
        }],
      },
    }));

    expect(ensureStableHookForLaunch("claude", undefined, { stable_mode: "team" })).toBe(true);
    fs.chmodSync(path.join(claudeDir, "hooks", "stable-feed.sh"), 0o600);
    expect(ensureStableHookForLaunch("claude", undefined, { stable_mode: "solo" })).toBe(true);

    const hookPath = path.join(claudeDir, "hooks", "stable-feed.sh");
    expect(fs.readFileSync(hookPath, "utf-8")).toBe(STABLE_FEED_HOOK);
    expect(fs.statSync(hookPath).mode & 0o777).toBe(0o755);
    let settings = JSON.parse(fs.readFileSync(path.join(claudeDir, "settings.json"), "utf-8"));
    const commands = settings.hooks.SessionStart.flatMap(
      (matcher: { hooks?: Array<{ command?: string }> }) =>
        (matcher.hooks ?? []).map((hook) => hook.command),
    );
    expect(commands.filter((command: string) => command?.includes("stable-feed.sh"))).toHaveLength(1);
    expect(commands).toContain("/tmp/keep-me.sh");

    removeStableHook();

    expect(fs.existsSync(hookPath)).toBe(false);
    settings = JSON.parse(fs.readFileSync(path.join(claudeDir, "settings.json"), "utf-8"));
    expect(settings.hooks.SessionStart).toEqual([{
      matcher: "",
      hooks: [{ type: "command", command: "/tmp/keep-me.sh" }],
    }]);
  });

  test("leaves stable off unless config or explicit prefs enable it", () => {
    let installs = 0;
    const install = () => { installs++; };

    expect(ensureStableHookForLaunch("claude", undefined, {}, install)).toBe(false);
    expect(ensureStableHookForLaunch("claude", "team", { stable_mode: "off" }, install)).toBe(false);
    expect(ensureStableHookForLaunch("codex", undefined, {}, install)).toBe(false);
    // Clients without a hook mechanism never install, even when enabled.
    expect(ensureStableHookForLaunch("gemini", undefined, { stable_mode: "team" }, install)).toBe(false);
    expect(ensureStableHookForLaunch("pi", "team", {}, install)).toBe(false);
    expect(installs).toBe(0);

    expect(ensureStableHookForLaunch("claude", "solo", {}, install)).toBe(true);
    expect(ensureStableHookForLaunch("codex", undefined, { stable_mode: "team" }, install)).toBe(true);
    expect(ensureStableHookForLaunch("cursor", "team", {}, install)).toBe(true);
    expect(ensureStableHookForLaunch("opencode", "solo", {}, install)).toBe(true);
    expect(installs).toBe(4);
  });
});

describe("per-client stable hook installers", () => {
  function freshHome(): string {
    scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-stable-clients-"));
    process.env.HOME = scratchHome;
    delete process.env.XDG_CONFIG_HOME;
    return scratchHome;
  }

  test("codex: merges into hooks.json, is idempotent, and removal preserves foreign hooks", () => {
    const home = freshHome();
    const codexDir = path.join(home, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, "hooks.json"), JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "/tmp/keep-me.sh" }] }],
        PreToolUse: [{ hooks: [{ type: "command", command: "/tmp/other.sh" }] }],
      },
    }));

    installStableHookCodex();
    installStableHookCodex();

    const scriptPath = path.join(home, ".codecast", "hooks", "stable-feed-codex.sh");
    expect(fs.statSync(scriptPath).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(scriptPath, "utf-8")).toContain("stable-context --client codex");

    let config = JSON.parse(fs.readFileSync(path.join(codexDir, "hooks.json"), "utf-8"));
    const commands = config.hooks.SessionStart.flatMap((m: any) => (m.hooks ?? []).map((h: any) => h.command));
    expect(commands.filter((c: string) => c === scriptPath)).toHaveLength(1);
    expect(commands).toContain("/tmp/keep-me.sh");
    const entry = config.hooks.SessionStart.flatMap((m: any) => m.hooks ?? []).find((h: any) => h.command === scriptPath);
    expect(entry.additionalContextLimit).toBe(0);

    removeStableHookCodex();
    expect(fs.existsSync(scriptPath)).toBe(false);
    config = JSON.parse(fs.readFileSync(path.join(codexDir, "hooks.json"), "utf-8"));
    expect(config.hooks.SessionStart).toEqual([{ hooks: [{ type: "command", command: "/tmp/keep-me.sh" }] }]);
    expect(config.hooks.PreToolUse).toEqual([{ hooks: [{ type: "command", command: "/tmp/other.sh" }] }]);
  });

  test("codex: enables the hooks feature flag but respects an explicit opt-out", () => {
    const home = freshHome();
    const codexDir = path.join(home, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });

    // No config.toml at all → created with the flag.
    installStableHookCodex();
    expect(fs.readFileSync(path.join(codexDir, "config.toml"), "utf-8")).toBe("[features]\nhooks = true\n");

    // Existing [features] table → flag inserted, other keys preserved.
    fs.writeFileSync(path.join(codexDir, "config.toml"), 'model = "gpt-5"\n\n[features]\nmulti_agent = true\n');
    installStableHookCodex();
    expect(fs.readFileSync(path.join(codexDir, "config.toml"), "utf-8")).toBe(
      'model = "gpt-5"\n\n[features]\nhooks = true\nmulti_agent = true\n',
    );

    // Explicit hooks = false → untouched.
    const optOut = "[features]\nhooks = false\n";
    fs.writeFileSync(path.join(codexDir, "config.toml"), optOut);
    installStableHookCodex();
    expect(fs.readFileSync(path.join(codexDir, "config.toml"), "utf-8")).toBe(optOut);
  });

  test("cursor: merges into hooks.json alongside another product's hooks", () => {
    const home = freshHome();
    const cursorDir = path.join(home, ".cursor");
    fs.mkdirSync(cursorDir, { recursive: true });
    fs.writeFileSync(path.join(cursorDir, "hooks.json"), JSON.stringify({
      version: 1,
      hooks: {
        beforeSubmitPrompt: [{ command: "/other/product.sh Start" }],
        sessionStart: [{ command: "/other/product-session.sh" }],
      },
    }));

    installStableHookCursor();
    installStableHookCursor();

    const scriptPath = path.join(home, ".codecast", "hooks", "stable-feed-cursor.sh");
    expect(fs.readFileSync(scriptPath, "utf-8")).toContain("stable-context --client cursor");

    let config = JSON.parse(fs.readFileSync(path.join(cursorDir, "hooks.json"), "utf-8"));
    expect(config.version).toBe(1);
    expect(config.hooks.sessionStart.filter((h: any) => h.command === scriptPath)).toHaveLength(1);
    expect(config.hooks.sessionStart.map((h: any) => h.command)).toContain("/other/product-session.sh");
    expect(config.hooks.beforeSubmitPrompt).toEqual([{ command: "/other/product.sh Start" }]);

    removeStableHookCursor();
    config = JSON.parse(fs.readFileSync(path.join(cursorDir, "hooks.json"), "utf-8"));
    expect(config.hooks.sessionStart).toEqual([{ command: "/other/product-session.sh" }]);
  });

  test("opencode: drops a plugin that shells the gated script; removal deletes both", () => {
    const home = freshHome();
    const ocDir = path.join(home, ".config", "opencode");
    fs.mkdirSync(ocDir, { recursive: true });

    installStableHookOpencode();

    const scriptPath = path.join(home, ".codecast", "hooks", "stable-feed-opencode.sh");
    const pluginPath = path.join(ocDir, "plugins", "codecast-stable.js");
    const plugin = fs.readFileSync(pluginPath, "utf-8");
    expect(plugin).toContain("experimental.chat.system.transform");
    expect(plugin).toContain(JSON.stringify(scriptPath));
    expect(fs.readFileSync(scriptPath, "utf-8")).toContain("stable-context --client opencode");

    removeStableHookOpencode();
    expect(fs.existsSync(pluginPath)).toBe(false);
    expect(fs.existsSync(scriptPath)).toBe(false);
  });

  test("installers are no-ops for clients not present on the machine", () => {
    const home = freshHome();
    installStableHookCodex();
    installStableHookCursor();
    installStableHookOpencode();
    expect(fs.existsSync(path.join(home, ".codex"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".cursor"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".config", "opencode"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".codecast", "hooks"))).toBe(false);
  });
});
