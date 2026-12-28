import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ownTempDir, remakeOwnTempFolder } from "./folderSync.js";
import { functionBlock } from "./test-helpers/sourceRegion.js";

// On 2026-12-27 a restart emptied a Mac's temp folder. The 16 sessions that had run in <temp>/card
// were refused every ten minutes from then on, their messages held, and told to start on "the
// machine that has it", which was this one.
describe("a session's folder in this user's own temp folder", () => {
  let tmp: string;
  const record = (over: Record<string, string | null> = {}) => async () => ({ git_root: null, git_remote_url: null, ...over });
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "own-temp-")); });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test("is made again, private to the user, after the system emptied it", async () => {
    const folder = path.join(tmp, "work", "card");
    expect(await remakeOwnTempFolder(folder, record(), () => {}, tmp)).toBe(folder);
    expect(fs.readdirSync(folder)).toEqual([]);
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
  });

  test("is made again when the start recorded the folder as its own root", async () => {
    const folder = path.join(tmp, "card");
    expect(await remakeOwnTempFolder(folder, record({ git_root: folder }), () => {}, tmp)).toBe(folder);
  });

  test("is the same folder through the temp folder's other name (/var and /private/var)", async () => {
    const alias = `${tmp}-alias`;
    fs.symlinkSync(tmp, alias);
    try {
      expect(await remakeOwnTempFolder(path.join(alias, "card"), record(), () => {}, tmp)).toBe(path.join(alias, "card"));
      expect(fs.existsSync(path.join(tmp, "card"))).toBe(true);
    } finally { fs.unlinkSync(alias); }
  });

  test("a checkout, or a session whose record cannot be read, gets no empty folder", async () => {
    const folder = path.join(tmp, "repo", "packages");
    expect(await remakeOwnTempFolder(folder, record({ git_remote_url: "git@github.com:a/b.git" }), () => {}, tmp)).toBeNull();
    expect(await remakeOwnTempFolder(folder, record({ git_root: path.join(tmp, "repo") }), () => {}, tmp)).toBeNull();
    expect(await remakeOwnTempFolder(folder, async () => null, () => {}, tmp)).toBeNull();
    expect(await remakeOwnTempFolder(folder, async () => { throw new Error("offline"); }, () => {}, tmp)).toBeNull();
    expect(fs.existsSync(path.join(tmp, "repo"))).toBe(false);
  });

  test("a folder elsewhere is left to the other machines", async () => {
    expect(await remakeOwnTempFolder(path.join(tmp, "..", "elsewhere-card"), record(), () => {}, tmp)).toBeNull();
    expect(await remakeOwnTempFolder(tmp, record(), () => {}, tmp)).toBeNull();
    expect(await remakeOwnTempFolder("card", record(), () => {}, tmp)).toBeNull();
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "own-temp-out-"));
    fs.symlinkSync(out, path.join(tmp, "link"));
    expect(await remakeOwnTempFolder(path.join(tmp, "link", "card"), record(), () => {}, tmp)).toBeNull();
    expect(fs.readdirSync(out)).toEqual([]);
    fs.rmSync(out, { recursive: true });
  });

  test("one that cannot be made is refused as before, and the log says why", async () => {
    fs.writeFileSync(path.join(tmp, "file"), "");
    const said: string[] = [];
    expect(await remakeOwnTempFolder(path.join(tmp, "file", "card"), record(), (l) => said.push(l), tmp)).toBeNull();
    expect(said.join()).toContain("could not be made again");
  });

  test("only a Mac's per-user temp folder counts: a shared /tmp does not say whose folder it was", () => {
    expect(ownTempDir("/var/folders/v1/abc_123/T", "darwin")).toBe("/var/folders/v1/abc_123/T");
    expect(ownTempDir("/private/var/folders/v1/abc_123/T/", "darwin")).toBe("/private/var/folders/v1/abc_123/T/");
    expect(ownTempDir("/tmp", "darwin")).toBeNull();
    expect(ownTempDir("/tmp", "linux")).toBeNull();
    expect(ownTempDir("/var/folders/v1/abc_123/T", "linux")).toBeNull();
  });

  test("the daemon tries it before it refuses the folder, and only for a session this machine may run", () => {
    const fetch = functionBlock(fs.readFileSync(path.join(import.meta.dir, "folderFetchFromPeers.ts"), "utf8"), "fetchFolderFromPeers").text;
    const at = fetch.indexOf("remakeOwnTempFolder(recorded");
    expect(at).toBeGreaterThan(fetch.indexOf("owner !== deviceId()"));
    expect(at).toBeLessThan(fetch.indexOf("folderCantTravel(recorded, home)"));
  });
});
