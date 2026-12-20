// What one server may be told about a machine's folders and sessions: the one
// answer every sending path asks, from plain values and from the files on disk.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { activeServer } from "./active.js";
import { LEDGER_FILE, ServerLedger } from "./ledger.js";
import { addressServesFolder, folderIsServedHere, refusalForOtherServer } from "./resolve.js";
import { diskFilter, diskScope, makeScope } from "./scope.js";
import { writeServerStore } from "./store.js";

const rules = [{ path_prefix: "/w", server: "work" }, { path_prefix: "/w/shared", server: "default" }];
const owners: Record<string, string> = { "sess-w": "work", "sess-d": "default" };
const state = (server: string, over: object = {}) => ({ server, rules, held: false, serverOfId: (id: string) => owners[id], ...over });

describe("the scope of a server", () => {
  test("the default may be told about the folders no rule gives away, and a server only about its own", () => {
    const def = makeScope(state("default"));
    const work = makeScope(state("work"));
    expect([def.folder("/x"), def.folder("/w/app"), def.folder("/w/shared/a")]).toEqual([true, false, true]);
    expect([work.folder("/x"), work.folder("/w/app"), work.folder("/w/shared/a")]).toEqual([false, true, false]);
  });

  test("a session no ledger line names belongs to the default, the way the router counts it", () => {
    const def = makeScope(state("default"));
    expect([def.session("sess-w"), def.session("sess-d"), def.session("sess-new")]).toEqual([false, true, true]);
    expect(makeScope(state("work")).session("sess-new")).toBe(false);
  });

  test("lists keep what the server may be told about, in order", () => {
    const def = makeScope(state("default"));
    expect(def.folders([{ r: "/w/app" }, { r: "/x" }, { r: "/y" }], (i) => i.r).map((i) => i.r)).toEqual(["/x", "/y"]);
    expect(def.sessions(["sess-d", "sess-w", "sess-n"], (i) => i)).toEqual(["sess-d", "sess-n"]);
  });

  test("a missing folder or id names nothing, so it may be told", () => {
    const def = makeScope(state("default"));
    expect([def.folder(undefined), def.folder(""), def.session(undefined)]).toEqual([true, true, true]);
  });

  test("rules that cannot take effect hold their folders back from every server", () => {
    const held = { held: true };
    expect([makeScope(state("default", held)).folder("/w/app"), makeScope(state("work", held)).folder("/w/app")]).toEqual([false, false]);
    expect(makeScope(state("default", held)).folder("/x")).toBe(true);
  });

  test("an open scope (no extra server stored) hands every list back untouched", () => {
    const open = makeScope({ ...state("default"), open: true });
    const items = [{ r: "/w/app" }];
    expect(open.folders(items, (i) => i.r)).toBe(items);
    expect(open.folder("/w/app")).toBe(true);
  });
});

describe("the scope of this process, read from disk", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "scope-")); });
  afterEach(() => { activeServer.current = null; fs.rmSync(dir, { recursive: true, force: true }); });

  const store = () => writeServerStore({ servers: { work: { url: "https://work.example", auth_token: "x", user_id: "u" } }, rules: [{ path_prefix: "/w", server: "work" }] }, dir);

  test("a machine with no servers.json is open and reads nothing else", () => {
    const scope = diskScope(dir);
    expect(scope.open).toBe(true);
    expect(folderIsServedHere("/w/app", dir)).toBe(true);
  });

  test("the default process is told about folders and sessions the rules and the ledger leave to it", () => {
    store();
    new ServerLedger(path.join(dir, LEDGER_FILE)).pin("sess-w", "conv-w", "work");
    expect([folderIsServedHere("/w/app", dir), folderIsServedHere("/x", dir)]).toEqual([false, true]);
    const scope = diskScope(dir);
    expect([scope.session("sess-w"), scope.session("conv-w"), scope.session("sess-other")]).toEqual([false, false, true]);
  });

  test("the one predicate cast repair and health --reconcile filter with asks for the session and the folder together", () => {
    store();
    new ServerLedger(path.join(dir, LEDGER_FILE)).pin("sess-w", "conv-w", "work");
    const inScope = diskFilter(dir);
    expect([inScope("sess-w", "/x"), inScope("sess-other", "/w/app"), inScope("sess-other", null), inScope("sess-other", "/x"), inScope("sess-other")]).toEqual([false, false, true, true, true]);
  });

  test("a process that selected a server speaks for that server", () => {
    store();
    activeServer.current = { name: "work", url: "https://work.example", token: "t" };
    expect([folderIsServedHere("/w/app", dir), folderIsServedHere("/x", dir)]).toEqual([true, false]);
  });

  test("a call is for the folder's server only when the address it is going to is that server's", () => {
    store();
    expect(addressServesFolder("https://work.example/", "/w/app", dir)).toBe(true);
    expect(addressServesFolder("https://me.example", "/w/app", dir)).toBe(false);
    expect(addressServesFolder("https://me.example", "/x", dir)).toBe(true);
    expect(addressServesFolder("https://work.example", "/x", dir)).toBe(false);
    expect(addressServesFolder("https://me.example", undefined, dir)).toBe(true);
  });

  test("a default-only feature refuses a folder or a conversation of another server and names it", () => {
    store();
    new ServerLedger(path.join(dir, LEDGER_FILE)).pin("sess-w", "conv-w", "work");
    expect(refusalForOtherServer({ folder: "/w/app" }, "cloud hosts", dir)).toContain("is set to server work, and cloud hosts belong to the default server");
    expect(refusalForOtherServer({ conversationId: "conv-w" }, "cloud hosts", dir)).toContain("syncs to server work, and cloud hosts belong to the default server");
    expect(refusalForOtherServer({ folder: "/x", conversationId: "conv-d" }, "cloud hosts", dir)).toBeNull();
  });

  test("a single-server machine is never refused", () => {
    expect(refusalForOtherServer({ folder: "/w/app", conversationId: "conv-w" }, "cloud hosts", dir)).toBeNull();
  });
});
