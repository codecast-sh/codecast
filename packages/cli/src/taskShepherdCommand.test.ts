import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Command } from "commander";
import { readFileSync } from "node:fs";
import { NO_ROUTE_TEXT, shepherdWords } from "./taskShepherdCommand";
import { registerTaskGraphCommands, type GraphDeps } from "./taskGraphCommands";

const NOW = Date.UTC(2026, 11, 25, 12);
const strip = (lines: string[]) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");

describe("the words of the line", () => {
  test("not shepherded, and why it stopped", () => {
    expect(shepherdWords("ct-1", null)).toEqual(["ct-1 is not shepherded"]);
    expect(shepherdWords("ct-1", { enabled: false, off_reason: "done" })[0]).toMatch(/released because the task is done/);
    expect(shepherdWords("ct-1", { enabled: false, off_reason: "access" })[0]).toMatch(/can no longer open the task/);
  });

  test("a teammate who cannot open the session learns that it is shepherded, not by what", () => {
    expect(shepherdWords("ct-1", { enabled: true, mine: false })).toEqual(["ct-1 is shepherded by a session you cannot open"]);
  });

  test("each state says what happens next", () => {
    const base = { enabled: true, mine: true, per_hour: 6, session: { id: "c1", short_id: "jx1", title: "Queue work" } };
    expect(strip(shepherdWords("ct-1", { ...base, state: "idle" }, NOW))).toContain("nothing waits");
    expect(strip(shepherdWords("ct-1", { ...base, state: "waiting", waiting: 2 }, NOW))).toContain("2 things wait for the next message");
    expect(strip(shepherdWords("ct-1", { ...base, state: "paused", waiting: 1 }, NOW))).toContain("paused: 1 thing kept");
    const limited = strip(shepherdWords("ct-1", { ...base, state: "limited", waiting: 3, limited_until: NOW + 600_000 }, NOW));
    expect(limited).toMatch(/woke 6 times this hour/);
    expect(limited).toContain("3 waiting");
    const kept = strip(shepherdWords("ct-1", { ...base, state: "idle", kept: [{ who: "mia", where: "linear", what: "comment" }] }, NOW));
    expect(kept).toContain("1 kept: mia, Linear");
    expect(kept).toContain("cast task shepherd ct-1 tell");
    expect(strip(shepherdWords("ct-1", { ...base, mine: false, state: "idle", kept: [{ who: "mia", where: "linear", what: "comment" }] }, NOW))).not.toContain("tell");
    expect(strip(shepherdWords("ct-1", { ...base, state: "idle" }, NOW))).toContain('session jx1 "Queue work"');
  });
});

describe("cast task shepherd", () => {
  let out: string[];
  let err: string[];
  const real = { log: console.log, error: console.error, exit: process.exit };
  beforeEach(() => {
    out = []; err = [];
    console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
    console.error = (...a: unknown[]) => { err.push(a.join(" ")); };
    (process as any).exit = (code?: number) => { throw new Error(`exit ${code}`); };
  });
  afterEach(() => { console.log = real.log; console.error = real.error; (process as any).exit = real.exit; });

  const run = async (args: string[], over: Partial<GraphDeps> = {}) => {
    const posts: Array<{ path: string; body: any }> = [];
    const deps: GraphDeps = {
      cliPost: async (path, body) => { posts.push({ path, body }); return { task: { short_id: "ct-1", title: "Pick a queue" }, shepherd: { enabled: true, mine: true, state: "idle", waiting: 0, per_hour: 6, session: { id: "c1", short_id: "jx1" } } }; },
      sessionId: () => "own-session", cwd: () => "/x", printJson: (v) => out.push(JSON.stringify(v)), workspace: async () => ({ workspace: "personal" }), ...over,
    };
    const program = new Command().exitOverride();
    registerTaskGraphCommands(program.command("task"), program.command("plan"), deps);
    await program.parseAsync(["node", "cast", "task", "shepherd", ...args]);
    return posts;
  };

  test("on names this session by default, or the one given with --for", async () => {
    expect((await run(["ct-1", "on"]))[0]).toEqual({ path: "/cli/work/shepherd", body: { short_id: "ct-1", action: "on", session: "own-session" } });
    expect((await run(["ct-1", "on", "--for", "jx9"]))[0].body.session).toBe("jx9");
    expect(strip(out)).toContain("ok ct-1 is shepherded by session jx1");
  });

  test("status and off name no session", async () => {
    expect((await run(["ct-1", "status"]))[0].body).toEqual({ short_id: "ct-1", action: "status" });
    expect((await run(["ct-1", "off"]))[0].body).toEqual({ short_id: "ct-1", action: "off" });
  });

  test("tell sends what was kept, names no session, and prints the line it leaves", async () => {
    expect((await run(["ct-1", "tell"]))[0]).toEqual({ path: "/cli/work/shepherd", body: { short_id: "ct-1", action: "tell" } });
    expect(strip(out)).toContain("ok ct-1 is shepherded by session jx1");
  });

  test("--json prints the answer as it came", async () => {
    await run(["ct-1", "status", "--json"]);
    expect(JSON.parse(out[0]).shepherd.state).toBe("idle");
  });

  test("a terminal in no session must name one to turn it on", async () => {
    await expect(run(["ct-1", "on"], { sessionId: () => null })).rejects.toThrow("exit 1");
    expect(err.join("\n")).toContain("--for <session>");
  });

  test("a server without the route says so in words", async () => {
    const missing = async () => { throw Object.assign(new Error("API error (404) on /cli/work/shepherd"), { status: 404 }); };
    await expect(run(["ct-1", "status"], { cliPost: missing as any })).rejects.toThrow("exit 1");
    expect(err).toEqual([NO_ROUTE_TEXT]);
  });

  test("a task that is not there, and a word that is not an action", async () => {
    await expect(run(["ct-9", "status"], { cliPost: (async () => ({ task: null, shepherd: null })) as any })).rejects.toThrow("exit 1");
    expect(err[0]).toBe("Task not found: ct-9");
    await expect(run(["ct-1", "maybe"])).rejects.toThrow("exit 1");
    expect(err[1]).toContain('Say on, off, status or tell');
  });
});

describe("the command is off the boot graph", () => {
  test("taskGraphCommands declares it and imports its code only when it runs", () => {
    const source = readFileSync(new URL("./taskGraphCommands.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/^import .*from "\.\/taskShepherdCommand(\.js)?";/m);
    expect(source).toContain('await import("./taskShepherdCommand.js")');
  });
});
