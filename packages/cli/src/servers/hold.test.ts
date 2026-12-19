// What happens when the stored servers cannot tell the daemon where a session
// goes: a servers.json that cannot be read holds every session no ledger line
// names, and a ledger that still pins sessions to a server that is no longer
// stored keeps them off the default. Real router, real ledger, real scope and
// the real chooser, with the HTTP layer a recorder.

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SyncService } from "../syncService.js";
import { serversHarness } from "../test-helpers/serversHarness.js";
import { hereScope, routedSync } from "./boot.js";
import { chooseServer, type ChooseInput } from "./choose.js";
import { runRm, type ServersCliDeps } from "./command.js";
import { LEDGER_FILE, ServerLedger } from "./ledger.js";
import { diskScope } from "./scope.js";
import { readServerStore, serversPath } from "./store.js";

const h = serversHarness("servers-hold-");
const SESSION_W = "aaaaaaaa-0000-4000-8000-000000000001";
const SESSION_D = "cccccccc-0000-4000-8000-000000000003";
const SESSION_N = "dddddddd-0000-4000-8000-000000000004";
const BROKEN = '{"servers":{"work":{"url":"https://work.example","auth_token":"t"}},"rules":[{"path_prefix":"/w","server":"work"}],}';

const ledger = () => new ServerLedger(path.join(h.dir, LEDGER_FILE));

describe("a servers.json that cannot be read", () => {
  test("it is marked unreadable, with the file named, and no rule is taken from it", () => {
    for (const text of [BROKEN, "[]", '{"rules":{"a":1}}', '{"servers":{"work":{}}}', '{"rules":[{"path_prefix":"/w"}]}']) {
      fs.writeFileSync(serversPath(h.dir), text);
      const read = readServerStore(h.dir);
      expect(read.unreadable).toBe(true);
      expect(read.rules).toEqual([]);
      expect(read.problems[0]).toContain(serversPath(h.dir));
    }
    fs.writeFileSync(serversPath(h.dir), JSON.stringify({ rules: [{ path_prefix: "relative/dir", server: "default" }] }));
    expect(readServerStore(h.dir).unreadable).toBe(true);
    fs.writeFileSync(serversPath(h.dir), JSON.stringify({ servers: { a: { url: "https://a.example" } }, rules: [{ path_prefix: "/x", server: "a" }, { path_prefix: "/x", server: "default" }] }));
    const overlapping = readServerStore(h.dir);
    expect(overlapping.problems).not.toEqual([]);
    expect(overlapping.unreadable).toBeFalsy();
  });

  test("a new session is held wherever it runs, a folder rule's or not, and nothing reaches any server", async () => {
    fs.writeFileSync(serversPath(h.dir), BROKEN);
    const svc = h.boot(null);
    await expect(h.create(svc, SESSION_W, "/w/a")).rejects.toThrow(serversPath(h.dir));
    await expect(h.create(svc, SESSION_N, "/elsewhere/b")).rejects.toThrow(serversPath(h.dir));
    expect(h.seen).toHaveLength(0);
    expect(ledger().serverOfSession(SESSION_W)).toBeUndefined();
  });

  test("a session already pinned to the default keeps syncing, and its calls never need the rules", async () => {
    fs.writeFileSync(serversPath(h.dir), BROKEN);
    const svc = h.boot(null, { [SESSION_D]: "conv-d" });
    await svc.updateTitle("conv-d", "still here");
    expect(h.drain()).toEqual([["https://me.example", "conversations:updateTitle"]]);
  });

  test("a call that names a folder and no pinned session is refused, not matched against rules nobody can read", async () => {
    fs.writeFileSync(serversPath(h.dir), BROKEN);
    const svc = h.boot(null);
    await expect(svc.updateSessionId("conv-x", SESSION_N, "/w/x")).rejects.toThrow(/cannot be matched to a server/);
    expect(h.seen).toHaveLength(0);
  });

  test("the daemon's scope holds every folder and every unpinned session from the default, and keeps a pinned one", () => {
    fs.writeFileSync(serversPath(h.dir), BROKEN);
    h.boot(null, { [SESSION_D]: "conv-d" });
    const scope = hereScope();
    expect(scope.folder("/w/a")).toBe(false);
    expect(scope.folder("/elsewhere")).toBe(false);
    expect(scope.folder(undefined)).toBe(true);
    expect(scope.session(SESSION_D)).toBe(true);
    expect(scope.session(SESSION_N)).toBe(false);
    expect(routedSync()?.heldAll()).toBe(true);
  });

  test("a cast process reads the same scope from the files", () => {
    fs.writeFileSync(serversPath(h.dir), BROKEN);
    new ServerLedger(path.join(h.dir, LEDGER_FILE)).pin(SESSION_D, "conv-d", "default");
    const scope = diskScope(h.dir);
    expect(scope.folder("/elsewhere")).toBe(false);
    expect(scope.session(SESSION_D)).toBe(true);
    expect(scope.session(SESSION_N)).toBe(false);
  });
});

describe("the CLI with a servers.json that cannot be read", () => {
  const input = (argv: string[], over: Partial<ChooseInput> = {}): ChooseInput => ({
    argv: ["bun", "cast", ...argv], env: {}, cwd: "/elsewhere", store: { servers: {}, rules: [], problems: ["/x/servers.json is not valid JSON"], unreadable: true },
    defaultUrl: ME_URL, policyLocked: false, tokenOf: () => undefined, ...over,
  });
  const ME_URL = "https://me.example";

  test("every folder is refused, with the file named, until the file is fixed or --server default is given", () => {
    for (const cwd of ["/elsewhere", "/w/a", "/home/me"]) {
      const c = chooseServer(input(["feed"], { cwd }));
      expect(c.kind).toBe("error");
      if (c.kind === "error") {
        expect(c.message).toContain("/x/servers.json is not valid JSON");
        expect(c.message).toContain("--server default");
      }
    }
    expect(chooseServer(input(["feed", "--server", "default"])).kind).toBe("none");
    expect(chooseServer(input(["feed"], { env: { CODECAST_SERVER: "default" } })).kind).toBe("none");
    expect(chooseServer(input(["feed", "--server", "work"])).kind).toBe("error");
  });

  test("a command run in a session already pinned to the default goes on, and the machine's own commands are never held", () => {
    expect(chooseServer(input(["feed"], { pinned: "default" })).kind).toBe("none");
    for (const verb of ["server", "config", "auth", "_daemon", "_watchdog", "_worker"]) expect(chooseServer(input([verb])).kind).toBe("none");
    expect(chooseServer(input(["feed", "--help"])).kind).toBe("none");
  });
});

describe("a ledger that still pins sessions to a server that is no longer stored", () => {
  test("with no servers.json at all, the daemon still routes, and the session is refused instead of sent to the default", async () => {
    ledger().pin(SESSION_W, "conv-b", "work");
    const svc = h.boot(null, { [SESSION_W]: "conv-b" });
    expect(routedSync()).not.toBeNull();
    await expect(svc.updateTitle("conv-b", "secret title")).rejects.toThrow(/server work is not configured/);
    await expect(svc.addMessages({ conversationId: "conv-b", messages: [] } as any)).rejects.toThrow(/server work/);
    expect(h.seen).toHaveLength(0);
  });

  test("after the last server is removed with --force the same holds, and new sessions use the default again", async () => {
    h.boot(); // writes the two servers and their rules
    ledger().pin(SESSION_W, "conv-b", "work");
    const deps: ServersCliDeps = { configDir: () => h.dir, defaultServer: () => ({ url: "https://me.example", locked: false }), cwd: () => "/", log: () => {}, login: () => { throw new Error("no sign-in here"); }, readStdin: () => "" };
    runRm("work", { force: true }, deps);
    runRm("lab", { force: true }, deps);
    expect(readServerStore(h.dir).servers).toEqual({});
    const svc = h.boot(null, { [SESSION_W]: "conv-b" });
    expect(routedSync()).not.toBeNull();
    await expect(svc.updateTitle("conv-b", "secret title")).rejects.toThrow(/server work/);
    expect(h.seen).toHaveLength(0);
    await h.create(svc, SESSION_N, "/w/a");
    expect(h.drain()).toEqual([["https://me.example", "conversations:createConversation"]]);
    expect(ledger().serverOfSession(SESSION_W)).toBe("work");
  });

  test("a machine whose ledger holds only default pins stays on the plain service, and the scope stays open", () => {
    ledger().pin(SESSION_D, "conv-d", "default");
    expect(h.boot(null)).toBeInstanceOf(SyncService);
    expect(routedSync()).toBeNull();
    expect(diskScope(h.dir).open).toBe(true);
  });

  test("a cast process knows the session is not the default's even with no servers.json", () => {
    ledger().pin(SESSION_W, "conv-b", "work");
    const scope = diskScope(h.dir);
    expect(scope.open).toBe(false);
    expect(scope.session(SESSION_W)).toBe(false);
    expect(scope.session(SESSION_N)).toBe(true);
  });

  test("the CLI inside that session is refused, naming the server, instead of falling to the default", () => {
    const c = chooseServer({ argv: ["bun", "cast", "feed"], env: {}, cwd: "/anywhere", store: { servers: {}, rules: [], problems: [] }, defaultUrl: "https://me.example", policyLocked: false, tokenOf: () => undefined, pinned: "work" });
    expect(c.kind).toBe("error");
    if (c.kind === "error") expect(c.message).toContain("server work");
  });
});
