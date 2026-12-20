// `cast server add|ls|rm|login|which|rule`: stored, validated, and never
// printing a token. The network and the browser are fakes.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bearerFromStored } from "../bearerToken.js";
import { pointCodecastDir } from "../test-helpers/codecastDir.js";
import { runAdd, runLogin, runLs, runMode, runRm, runRuleAdd, runRuleRm, runWhich, type ServersCliDeps } from "./command.js";
import { ServerLedger, LEDGER_FILE } from "./ledger.js";
import { LoginError } from "./login.js";
import { ServerConfigError } from "./rules.js";
import { readServerStore, serversPath } from "./store.js";

let dir: string;
let out: string[];
let prevDir: string | undefined;
let calls: Array<{ url: string; body: any }>;
let locked: boolean;
let exchange: { status: number; body: any };

const deps = (): ServersCliDeps => ({
  configDir: () => dir,
  defaultServer: () => ({ url: "https://me.example", locked }),
  cwd: () => "/home/me",
  log: (l) => out.push(l),
  readStdin: () => "setup-from-stdin\n",
  login: () => ({
    fetch: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: exchange.status === 200, status: exchange.status, statusText: "x", json: async () => exchange.body };
    },
    deviceId: () => "dev-1",
    browser: async () => ({ apiToken: "bearer-from-browser", userId: "u-browser" }),
  }),
});

beforeEach(() => {
  prevDir = process.env.CODECAST_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "server-cmd-"));
  pointCodecastDir(dir);
  out = [];
  calls = [];
  locked = false;
  exchange = { status: 200, body: { auth_token: "bearer-work", user_id: "u-work", team_id: "t-work" } };
});

afterEach(() => {
  if (prevDir === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = prevDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

const read = () => readServerStore(dir, "https://me.example");

describe("add, login and rules", () => {
  test("a server is stored without a sign-in, then signed in with a setup token that goes to its own address only", async () => {
    runAdd("work", "https://work.convex.cloud/", { webUrl: "https://web.work.example" }, deps());
    expect(read().servers.work).toEqual({ url: "https://work.convex.cloud", web_url: "https://web.work.example" });
    await runLogin("work", "setup-1", deps());
    expect(calls).toEqual([{ url: "https://work.convex.site/cli/exchange-token", body: { token: "setup-1", device_id: "dev-1" } }]);
    const entry = read().servers.work;
    expect(entry).toMatchObject({ user_id: "u-work", team_id: "t-work", token_origin: "https://work.convex.cloud" });
    expect(entry.auth_token).not.toContain("bearer-work");
    expect(bearerFromStored(entry.auth_token!)).toBe("bearer-work");
    expect((fs.statSync(serversPath(dir)).mode & 0o777).toString(8)).toBe("600");
    expect(out.join("\n")).not.toContain("bearer-work");
  });

  test("a token read from stdin, and the browser when none is given", async () => {
    runAdd("work", "https://work.convex.cloud", { webUrl: "https://web.work.example" }, deps());
    await runLogin("work", "-", deps());
    expect(calls[0].body.token).toBe("setup-from-stdin");
    await runLogin("work", undefined, deps());
    expect(bearerFromStored(read().servers.work.auth_token!)).toBe("bearer-from-browser");
  });

  test("the browser needs the server's web address, and a refused setup token names the server", async () => {
    runAdd("lab", "https://lab.convex.cloud", {}, deps());
    await expect(runLogin("lab", undefined, deps())).rejects.toThrow(/server lab.*web address/);
    exchange = { status: 401, body: {} };
    await expect(runLogin("lab", "bad", deps())).rejects.toThrow(/server lab \(https:\/\/lab\.convex\.cloud\) did not accept/);
    expect(await runLogin("lab", "bad", deps()).catch((e) => e)).toBeInstanceOf(LoginError);
    expect(read().servers.lab.auth_token).toBeUndefined();
  });

  test("a rule is refused for an unknown server, a duplicate folder, and a server that shares the default's address", () => {
    runAdd("work", "https://work.convex.cloud", {}, deps());
    expect(() => runRuleAdd("/srv/w", "nope", deps())).toThrow(/no server named nope/);
    runRuleAdd("/srv/w", "work", deps());
    expect(() => runRuleAdd("/srv/w/", "default", deps())).toThrow(ServerConfigError);
    expect(() => runRuleAdd("/srv/w", "work", deps())).toThrow(/two rules for \/srv\/w/);
    expect(() => runAdd("same", "https://me.example", { siteUrl: "https://me.example" }, deps())).toThrow(/one origin is one server/);
    expect(() => runRuleAdd("/", "work", deps())).toThrow(/every folder/);
    expect(() => runRuleAdd("relative/dir", "work", deps())).toThrow(/absolute/);
    expect(read().rules).toEqual([{ path_prefix: "/srv/w", server: "work" }]);
  });

  test("which says where a folder goes and why, longest rule first", () => {
    runAdd("work", "https://work.convex.cloud", {}, deps());
    runRuleAdd("/srv/w", "work", deps());
    runRuleAdd("/srv/w/public", "default", deps());
    out = [];
    runWhich("/srv/w/app", deps());
    runWhich("/srv/w/public/x", deps());
    runWhich("/elsewhere", deps());
    expect(out).toEqual([
      "/srv/w/app -> work (https://work.convex.cloud), by the rule for /srv/w",
      "/srv/w/public/x -> default (https://me.example), by the rule for /srv/w/public",
      "/elsewhere -> default (https://me.example), no rule covers it",
    ]);
  });

  test("a rule removal says sessions already synced keep their server", () => {
    runAdd("work", "https://work.convex.cloud", {}, deps());
    runRuleAdd("/srv/w", "work", deps());
    runRuleRm("/srv/w", deps());
    expect(read().rules).toEqual([]);
    expect(out.join("\n")).toContain("keep their server");
    expect(() => runRuleRm("/srv/w", deps())).toThrow(/no rule for/);
  });
});

describe("rm and ls", () => {
  test("a server with rules or synced sessions is not removed without --force, and sessions are never moved", () => {
    runAdd("work", "https://work.convex.cloud", {}, deps());
    runRuleAdd("/srv/w", "work", deps());
    expect(() => runRm("work", {}, deps())).toThrow(/Sessions never move between servers/);
    new ServerLedger(path.join(dir, LEDGER_FILE)).pin("sess-1", "conv-1", "work");
    runRm("work", { force: true }, deps());
    expect(read().servers).toEqual({});
    expect(read().rules).toEqual([]);
    expect(new ServerLedger(path.join(dir, LEDGER_FILE)).serverOfSession("sess-1")).toBe("work");
  });

  test("ls lists the default and each extra server, and never a token", async () => {
    runAdd("work", "https://work.convex.cloud", {}, deps());
    await runLogin("work", "setup-1", deps());
    runRuleAdd("/srv/w", "work", deps());
    out = [];
    runLs({}, deps());
    expect(out[0]).toBe("default  https://me.example  not signed in");
    expect(out[1]).toBe("work  https://work.convex.cloud  signed in  full  shares resources");
    expect(out.join("\n")).toContain("/srv/w -> work");
    expect(out.join("\n")).not.toContain("bearer-work");
    out = [];
    runLs({ json: true }, deps());
    const json = JSON.parse(out[0]);
    expect(json.servers.map((s: { name: string }) => s.name)).toEqual(["default", "work"]);
    expect(out[0]).not.toContain("bearer-work");
  });
});

describe("mode", () => {
  test("sync-only and full are written on the server's entry, the rest of it is kept, and ls shows each server's mode", async () => {
    runAdd("work", "https://work.convex.cloud", { webUrl: "https://web.work.example" }, deps());
    runAdd("lab", "https://lab.convex.cloud", {}, deps());
    await runLogin("work", "setup-1", deps());
    const signedIn = read().servers.work;
    out = [];
    runMode("work", "sync-only", deps());
    expect(read().servers.work).toEqual({ ...signedIn, mode: "sync-only" });
    expect(read().servers.lab.mode).toBeUndefined();
    expect(out.join("\n")).toContain("Server work is sync-only");
    expect(out.join("\n")).toContain("Nothing already synced changes");
    out = [];
    runLs({}, deps());
    expect(out.find((l) => l.startsWith("work "))).toBe("work  https://work.convex.cloud  signed in  sync-only  shares resources");
    expect(out.find((l) => l.startsWith("lab "))).toBe("lab  https://lab.convex.cloud  not signed in  full  shares resources");
    expect(out.find((l) => l.startsWith("default "))).not.toMatch(/full|sync-only/);
    out = [];
    runLs({ json: true }, deps());
    expect(JSON.parse(out[0]).servers.map((s: { name: string; mode?: string }) => [s.name, s.mode])).toEqual([["default", undefined], ["lab", "full"], ["work", "sync-only"]]);
    runMode("work", "full", deps());
    expect(read().servers.work).toEqual({ ...signedIn, mode: "full" });
    // Signing in again, or a team id, keeps the mode.
    runMode("work", "sync-only", deps());
    await runLogin("work", "setup-1", deps());
    expect(read().servers.work.mode).toBe("sync-only");
  });

  test("the default server has no mode, an unknown server and a mode that is neither value are refused, and nothing is written", () => {
    runAdd("work", "https://work.convex.cloud", {}, deps());
    const before = fs.readFileSync(serversPath(dir), "utf-8");
    expect(() => runMode("default", "sync-only", deps())).toThrow(/default server has no mode/);
    expect(() => runMode("default", "full", deps())).toThrow(/always runs its commands/);
    expect(() => runMode("nope", "sync-only", deps())).toThrow(/no server named nope/);
    for (const bad of ["read-only", "Sync-Only", "sync_only", "", "full "]) expect(() => runMode("work", bad, deps()), JSON.stringify(bad)).toThrow(/mode must be sync-only or full/);
    expect(fs.readFileSync(serversPath(dir), "utf-8")).toBe(before);
  });

  test("a policy that sets the server, and a store with problems, refuse it like every other change", () => {
    runAdd("work", "https://work.convex.cloud", {}, deps());
    locked = true;
    expect(() => runMode("work", "sync-only", deps())).toThrow(/policy sets the server/);
    locked = false;
    fs.writeFileSync(serversPath(dir), JSON.stringify({ version: 1, servers: { work: { url: "https://work.convex.cloud" } }, rules: [{ path_prefix: "/a", server: "work" }, { path_prefix: "/a", server: "work" }] }));
    expect(() => runMode("work", "sync-only", deps())).toThrow(/two rules for \/a/);
  });

  test("a stored mode this build does not know shows as held in ls", () => {
    fs.writeFileSync(serversPath(dir), JSON.stringify({ version: 1, servers: { work: { url: "https://work.convex.cloud", site_url: "https://work.convex.site", mode: "paused" } }, rules: [] }));
    runLs({}, deps());
    expect(out.find((l) => l.startsWith("work "))).toContain("unknown mode, its commands are held");
  });

  test("the verb is mounted under cast server, takes a name and a mode, and its help names the server it acts on", async () => {
    const { Command } = await import("commander");
    const { mountServerCommands } = await import("./command.js");
    const server = new Command("server");
    mountServerCommands(server, deps());
    const mode = server.commands.find((c) => c.name() === "mode")!;
    expect(mode.registeredArguments.map((a) => [a.name(), a.required])).toEqual([["name", true], ["mode", true]]);
    expect(mode.description()).toContain("sync-only");
    runAdd("work", "https://work.convex.cloud", {}, deps());
    await server.parseAsync(["mode", "work", "sync-only"], { from: "user" });
    expect(read().servers.work.mode).toBe("sync-only");
    process.exitCode = 0;
    const errors: string[] = [];
    const spy = console.error;
    console.error = (m: string) => { errors.push(m); };
    try { await server.parseAsync(["mode", "work", "paused"], { from: "user" }); } finally { console.error = spy; }
    expect(errors.join("\n")).toContain("mode must be sync-only or full");
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    expect(read().servers.work.mode).toBe("sync-only");
  });
});

describe("what is refused", () => {
  test("a policy that sets the server turns every change off", () => {
    locked = true;
    expect(() => runAdd("work", "https://work.convex.cloud", {}, deps())).toThrow(/policy sets the server/);
    expect(fs.existsSync(serversPath(dir))).toBe(false);
  });

  test("a store with problems is shown, not edited around", () => {
    fs.writeFileSync(serversPath(dir), JSON.stringify({ version: 1, servers: { work: { url: "https://work.convex.cloud" } }, rules: [{ path_prefix: "/a", server: "work" }, { path_prefix: "/a", server: "work" }] }));
    expect(() => runAdd("lab", "https://lab.convex.cloud", {}, deps())).toThrow(/two rules for \/a/);
    runLs({}, deps());
    expect(out.join("\n")).toContain("PROBLEM: two rules for /a");
  });

  test("a name that is the default's, or malformed, is refused", () => {
    expect(() => runAdd("default", "https://x.example", {}, deps())).toThrow(/config\.json's convex_url/);
    expect(() => runAdd("Bad Name", "https://x.example", {}, deps())).toThrow(/1 to 32 letters/);
  });
});

describe("a server whose address has no site", () => {
  test("is stored only with --site-url, and signs in through that address and records it", async () => {
    expect(() => runAdd("acme", "https://acme.cloudfront.net", {}, deps())).toThrow(/has no site address.*--site-url/);
    expect(() => runAdd("acme", "https://acme.cloudfront.net", { siteUrl: "http://acme.example" }, deps())).toThrow(/not an https address/);
    runAdd("acme", "https://acme.cloudfront.net", { siteUrl: "https://http.acme.example/" }, deps());
    expect(read().servers.acme).toEqual({ url: "https://acme.cloudfront.net", site_url: "https://http.acme.example" });
    await runLogin("acme", "setup-1", deps());
    expect(calls.map((c) => c.url)).toEqual(["https://http.acme.example/cli/exchange-token"]);
    expect(read().servers.acme).toMatchObject({ token_origin: "https://acme.cloudfront.net", token_site: "https://http.acme.example" });
  });

  test("a hand-written one is listed as a problem, and cannot sign in", async () => {
    fs.writeFileSync(serversPath(dir), JSON.stringify({ version: 1, servers: { acme: { url: "https://acme.cloudfront.net" } }, rules: [] }));
    const out: string[] = [];
    runLs({}, { ...deps(), log: (l) => out.push(l) });
    expect(out.join("\n")).toContain("PROBLEM: server acme (https://acme.cloudfront.net) has no site address");
    await expect(runLogin("acme", "setup-1", deps())).rejects.toThrow(/has no site address/);
    expect(calls).toEqual([]);
  });
});
