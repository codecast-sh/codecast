import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { BROWSE_RESULT_MAX_BYTES } from "@codecast/shared/contracts/browseFolders";
import { runBrowseFolders, type BrowseCommandDeps } from "./browseCommand.js";
import { commandLogContext } from "../commandLogContext.js";
import { resetFindDirs } from "./findDirs.js";

function tree(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "browse-cmd-"));
  for (const d of ["src/alpha/.git", "src/beta", "src/.hidden", "notes"]) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.writeFileSync(path.join(home, "src/file.txt"), "x");
  return home;
}
const depsFor = (home: string): BrowseCommandDeps => ({
  home: () => home,
  dirs: async (p, hidden, keep) => (await import("./browseHttp.js")).listDirectories(p, hidden, { ...(await import("./browseHttp.js")).defaultBrowseDeps, home: () => home }, keep),
  find: (q, h, keep) => import("./findDirs.js").then((m) => m.findDirs(q, h, keep)),
});

describe("browse_folders on the daemon", () => {
  test("dirs lists the folders under a path, with the machine's own home, and never a file", async () => {
    const home = tree();
    const out = await runBrowseFolders(JSON.stringify({ op: "dirs", folder: "~/src" }), depsFor(home));
    const got = JSON.parse(out.result!);
    expect(out.error).toBeUndefined();
    expect(got.home).toBe(home);
    expect(got.exists).toBe(true);
    expect(got.dirs.map((d: any) => d.name)).toEqual(["alpha", "beta"]);
    expect(got.dirs[0].repo).toBe(true);
  });
  test("hidden folders come only when asked", async () => {
    const home = tree();
    const got = JSON.parse((await runBrowseFolders(JSON.stringify({ op: "dirs", folder: `${home}/src`, hidden: true }), depsFor(home))).result!);
    expect(got.dirs.map((d: any) => d.name)).toContain(".hidden");
  });
  test("a folder that is not there answers exists false, as the loopback does", async () => {
    const home = tree();
    const got = JSON.parse((await runBrowseFolders(JSON.stringify({ op: "dirs", folder: `${home}/missing` }), depsFor(home))).result!);
    expect(got).toMatchObject({ exists: false, dirs: [] });
  });
  test("find answers the loopback's shape", async () => {
    resetFindDirs();
    const home = tree();
    const got = JSON.parse((await runBrowseFolders(JSON.stringify({ op: "find", q: "alp" }), depsFor(home))).result!);
    expect(got.home).toBe(home);
    expect(got.dirs.map((d: any) => d.name)).toEqual(["alpha"]);
    resetFindDirs();
  });
  test("bad arguments and a relative path are errors that name no path", async () => {
    const secret = "very-private-client-folder";
    for (const raw of [undefined, "x", JSON.stringify({ op: "mkdir", folder: `/${secret}` }), JSON.stringify({ op: "dirs", folder: `/${secret}`, extra: 1 })]) {
      const out = await runBrowseFolders(raw, depsFor(os.tmpdir()));
      expect(out.result).toBeUndefined();
      expect(out.error).toBe("browse_folders needs op dirs with a path, or op find with a text");
      expect(out.error).not.toContain(secret);
    }
  });
  test("a relative path is refused by the listing itself, with a message that names no path", async () => {
    const out = await runBrowseFolders(JSON.stringify({ op: "dirs", folder: "private-relative-name" }), depsFor(os.tmpdir()));
    expect(out).toEqual({ error: "path must be absolute or ~-relative" });
  });
  test("a listing that throws is an error that carries neither the message nor the path", async () => {
    const out = await runBrowseFolders(JSON.stringify({ op: "dirs", folder: "/private/place" }), { home: () => "/h", dirs: async () => { throw new Error("EACCES /private/place"); }, find: async () => [] });
    expect(out).toEqual({ error: "could not list folders" });
    const found = await runBrowseFolders(JSON.stringify({ op: "find", q: "secretname" }), { home: () => "/h", dirs: async () => null, find: async () => { throw new Error("secretname"); } });
    expect(found).toEqual({ error: "could not list folders" });
  });
  test("a listing that hangs is given up on, and at most two of them pile up", async () => {
    const free: Array<() => void> = [];
    const hung: BrowseCommandDeps = { timeoutMs: 20, home: () => "/h", dirs: () => new Promise((resolve) => free.push(() => resolve(null))), find: async () => [] };
    const ask = () => runBrowseFolders(JSON.stringify({ op: "dirs", folder: "/dead/mount" }), hung);
    for (let i = 0; i < 2; i++) expect(await ask()).toEqual({ error: "listing folders took too long" });
    expect(await ask()).toEqual({ error: "still listing other folders" });
    expect(free).toHaveLength(2);
    for (const f of free) f();
    await Bun.sleep(0);
    expect((await runBrowseFolders(JSON.stringify({ op: "find", q: "a" }), hung)).result).toBeDefined();
  });
  test("an answer over the cap is cut to fit", async () => {
    const dirs = Array.from({ length: 4000 }, (_, i) => ({ name: `folder-${i}-${"x".repeat(100)}`, path: `/h/${i}`, repo: false }));
    const out = await runBrowseFolders(JSON.stringify({ op: "dirs", folder: "/h" }), { home: () => "/h", dirs: async () => ({ home: "/h", path: "/h", exists: true, dirs }), find: async () => [] });
    expect(Buffer.byteLength(out.result!)).toBeLessThanOrEqual(BROWSE_RESULT_MAX_BYTES);
    expect(JSON.parse(out.result!).dirs.length).toBeGreaterThan(0);
  });
  test("the daemon's log line for the command holds no path and no text", () => {
    expect(commandLogContext(JSON.stringify({ op: "dirs", folder: "/private/place" }))).toBe("");
    expect(commandLogContext(JSON.stringify({ op: "find", q: "secretname" }))).toBe("");
  });
});
