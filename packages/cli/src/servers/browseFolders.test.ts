// `browse_folders` on a machine that syncs to two servers. The default server is the only one that sends it, and it is
// told of no folder a rule gives to the other: not asked for, not listed in its parent, not found by name, not as a checkout.

import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { listDirectories, defaultBrowseDeps } from "../fs/browseHttp.js";
import { runBrowseFolders } from "../fs/browseCommand.js";
import { findDirs, resetFindDirs } from "../fs/findDirs.js";
import { serversHarness } from "../test-helpers/serversHarness.js";
import { serversPath } from "./store.js";

const h = serversHarness("servers-browse-");
afterEach(resetFindDirs);

/** A home with a folder for each server, and what the default server gets for a request, error included. */
function machine() {
  const at = (...parts: string[]) => path.join(h.home, ...parts);
  for (const dir of ["work/acme-app/src", "work/open", "mine/acme-notes", "mine/tree"]) fs.mkdirSync(at(dir), { recursive: true });
  // A worktree of the default server's, made from a checkout of the other's, and a link into it.
  fs.mkdirSync(at("work/acme-app/.git/worktrees/tree"), { recursive: true });
  fs.writeFileSync(at("mine/tree/.git"), `gitdir: ${at("work/acme-app/.git/worktrees/tree")}\n`);
  fs.writeFileSync(at("work/acme-app/.git/worktrees/tree/commondir"), "../..\n");
  fs.symlinkSync(at("work/acme-app"), at("mine/link"));
  const deps = {
    home: () => h.home,
    dirs: (p: string, hidden: boolean, keep: any) => listDirectories(p, hidden, { ...defaultBrowseDeps, home: () => h.home }, keep),
    find: findDirs,
  };
  const ask = async (args: object) => {
    const out = await runBrowseFolders(JSON.stringify(args), deps);
    return { ...out, all: JSON.stringify(out) + h.logs.join("\n"), dirs: out.result ? JSON.parse(out.result).dirs as Array<{ name: string; checkout?: string }> : undefined };
  };
  return { at, ask, rules: [{ path_prefix: at("work"), server: "work" }, { path_prefix: at("work/open"), server: "default" }] };
}
const names = (out: { dirs?: Array<{ name: string }> }) => out.dirs?.map((d) => d.name);
const REFUSED = { error: "that folder is not listed here" };

describe("folders a rule gives to another server", () => {
  test("are answered with a fixed sentence, however they are written, there or not", async () => {
    const m = machine();
    h.boot(h.store({ rules: m.rules }));
    h.logs.length = 0;
    for (const folder of [m.at("work"), "~/work", "~/mine/../work/acme-app", ` ${m.at("work")}/`, m.at("work/missing"), "~/mine/link", "~/mine/link/missing/deeper"]) {
      const out = await m.ask({ op: "dirs", folder });
      expect({ error: out.error }).toEqual(REFUSED);
      expect(out.all).not.toMatch(/work|acme|missing|link/);
    }
    expect(names(await m.ask({ op: "dirs", folder: "~/work/open" }))).toEqual([]);
  });

  test("are left out of their parent's list, with links into them and checkouts there", async () => {
    const m = machine();
    h.boot(h.store({ rules: m.rules }));
    h.logs.length = 0;
    const home = await m.ask({ op: "dirs", folder: "~" });
    expect(names(home)).toEqual(["mine"]);
    const mine = await m.ask({ op: "dirs", folder: "~/mine" });
    expect(names(mine)).toEqual(["acme-notes", "tree"]);
    expect(home.all + mine.all).not.toMatch(/acme-app|work/);
    // As the daemon runs it.
    expect(JSON.parse((await runBrowseFolders(JSON.stringify({ op: "dirs", folder: h.home }))).result!).dirs).toEqual([{ name: "mine", path: m.at("mine"), repo: false }]);
  });

  test("are not found by name", async () => {
    const m = machine();
    h.boot(h.store({ rules: m.rules }));
    h.logs.length = 0;
    const found = await m.ask({ op: "find", q: "acme" });
    expect(names(found)).toEqual(["acme-notes"]);
    const tree = await m.ask({ op: "find", q: "tree" });
    expect(tree.dirs).toEqual([expect.objectContaining({ name: "tree", repo: true })]);
    expect(names(await m.ask({ op: "find", q: "src" }))).toEqual([]);
    expect(found.all + tree.all).not.toMatch(/acme-app|work/);
  });

  test("nothing is listed while the rules cannot be read", async () => {
    const m = machine();
    h.boot(h.store({ rules: m.rules }));
    fs.writeFileSync(serversPath(h.dir), "{ not json");
    expect({ error: (await m.ask({ op: "dirs", folder: "~/mine" })).error }).toEqual(REFUSED);
    expect(names(await m.ask({ op: "find", q: "acme" }))).toEqual([]);
  });

  test("a machine with one server lists everything, checkouts included", async () => {
    const m = machine();
    h.boot(null);
    expect(names(await m.ask({ op: "dirs", folder: "~" }))).toEqual(["mine", "work"]);
    const mine = await m.ask({ op: "dirs", folder: "~/mine" });
    expect(names(mine)).toEqual(["acme-notes", "link", "tree"]);
    expect(mine.dirs!.find((d) => d.name === "tree")!.checkout).toBe(m.at("work/acme-app"));
  });
});
