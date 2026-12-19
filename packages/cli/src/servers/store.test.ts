import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readServerStore, serversPath, updateStoredServer, writeServerStore } from "./store.js";

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "servers-store-")); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("servers.json", () => {
  test("no file is an empty store with no problems, and writes nothing", () => {
    const s = readServerStore(dir);
    expect(s).toEqual({ servers: {}, rules: [], problems: [] });
    expect(fs.existsSync(serversPath(dir))).toBe(false);
  });

  test("a store round-trips, is written private, and keeps each server's token in its own entry", () => {
    writeServerStore({
      servers: { work: { url: "https://convex.work.example", auth_token: "enc:AAA", user_id: "u1" }, lab: { url: "https://convex.lab.example", auth_token: "enc:BBB" } },
      rules: [{ path_prefix: "/work", server: "work" }],
    }, dir);
    expect(fs.statSync(serversPath(dir)).mode & 0o077).toBe(0);
    const s = readServerStore(dir);
    expect(s.problems).toEqual([]);
    expect(s.servers.work.auth_token).toBe("enc:AAA");
    expect(s.servers.lab.auth_token).toBe("enc:BBB");
    expect(s.rules).toEqual([{ path_prefix: "/work", server: "work" }]);
  });

  test("a store that would send one folder to two servers is never written", () => {
    expect(() => writeServerStore({
      servers: { a: { url: "https://a.example" }, b: { url: "https://b.example" } },
      rules: [{ path_prefix: "/x", server: "a" }, { path_prefix: "/x", server: "b" }],
    }, dir)).toThrow(/two rules for \/x/);
    expect(fs.existsSync(serversPath(dir))).toBe(false);
  });

  test("a hand-edited file with overlapping rules reads as invalid, with the problem named", () => {
    fs.writeFileSync(serversPath(dir), JSON.stringify({ version: 1, servers: { a: { url: "https://a.example" } }, rules: [{ path_prefix: "/x", server: "a" }, { path_prefix: "/x", server: "default" }] }));
    expect(readServerStore(dir).problems[0]).toMatch(/two rules for \/x/);
  });

  test("a torn file is a problem, never an empty rule set", () => {
    fs.writeFileSync(serversPath(dir), '{"version":1,"servers":{');
    const read = readServerStore(dir);
    expect(read.problems).toEqual([`${serversPath(dir)} is not valid JSON`]);
    expect(read.unreadable).toBe(true);
  });

  test("updateStoredServer changes one entry and leaves the others", () => {
    writeServerStore({ servers: { a: { url: "https://a.example", auth_token: "enc:A" }, b: { url: "https://b.example", auth_token: "enc:B" } }, rules: [] }, dir);
    expect(updateStoredServer("a", { team_id: "t1" }, dir)).toBe(true);
    const s = readServerStore(dir);
    expect(s.servers.a).toEqual({ url: "https://a.example", auth_token: "enc:A", team_id: "t1" });
    expect(s.servers.b.auth_token).toBe("enc:B");
    expect(updateStoredServer("zzz", { team_id: "t" }, dir)).toBe(false);
  });
});
