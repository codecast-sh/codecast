import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { storedFromBearer } from "../bearerToken.js";
import { readServerStore, serversPath, storedToken, updateStoredServer, writeServerStore } from "./store.js";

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

describe("a key the format does not have", () => {
  const TYPOS: Array<[string, object]> = [
    ["a misspelled top-level key", { servers: { a: { url: "https://a.example" } }, Rules: [{ path_prefix: "/x", server: "a" }] }],
    ["an unknown top-level key", { servers: {}, rules: [], extra: 1 }],
    ["a misspelled key in a server", { servers: { a: { url: "https://a.example", authtoken: "enc:A" } } }],
    ["a misspelled key in a rule", { servers: { a: { url: "https://a.example" } }, rules: [{ path_prefix: "/x", server: "a", servr: "default" }] }],
    ["a sign-in that is not text", { servers: { a: { url: "https://a.example", auth_token: 7 } } }],
  ];
  for (const [what, body] of TYPOS) {
    test(`${what} makes the file unreadable, never an empty rule set`, () => {
      fs.writeFileSync(serversPath(dir), JSON.stringify(body));
      const read = readServerStore(dir);
      expect(read.unreadable).toBe(true);
      expect(read.rules).toEqual([]);
      expect(read.problems[0]).toContain(serversPath(dir));
    });
  }

  test("the keys the writers produce still read", () => {
    fs.writeFileSync(serversPath(dir), JSON.stringify({ version: 1, servers: { a: { url: "https://a.example", auth_token: "enc:A", user_id: "u", team_id: "t", web_url: "https://w.example" } }, rules: [{ path_prefix: "/x", server: "a" }] }));
    const read = readServerStore(dir);
    expect(read.problems).toEqual([]);
    expect(read.unreadable).toBeUndefined();
  });
});

describe("what reading the file costs", () => {
  const put = (url: string) => fs.writeFileSync(serversPath(dir), JSON.stringify({ servers: { a: { url } }, rules: [] }));

  test("a machine with no servers.json asks the disk once per call and never opens a file", () => {
    const read = spyOn(fs, "readFileSync");
    const stat = spyOn(fs, "statSync");
    try {
      for (let i = 0; i < 50; i++) readServerStore(dir);
      expect(read.mock.calls.filter((c) => String(c[0]).endsWith("servers.json"))).toHaveLength(0);
      expect(stat.mock.calls.filter((c) => String(c[0]).endsWith("servers.json"))).toHaveLength(50);
    } finally {
      read.mockRestore();
      stat.mockRestore();
    }
  });

  test("a stored file is parsed once while it holds still, and again the moment it changes", async () => {
    put("https://a.example");
    await Bun.sleep(40);
    const read = spyOn(fs, "readFileSync");
    try {
      for (let i = 0; i < 20; i++) expect(readServerStore(dir).servers.a.url).toBe("https://a.example");
      expect(read.mock.calls.filter((c) => String(c[0]).endsWith("servers.json"))).toHaveLength(1);
      put("https://b.example");
      expect(readServerStore(dir).servers.a.url).toBe("https://b.example");
      expect(read.mock.calls.filter((c) => String(c[0]).endsWith("servers.json"))).toHaveLength(2);
      await Bun.sleep(40);
      for (let i = 0; i < 5; i++) readServerStore(dir);
      expect(read.mock.calls.filter((c) => String(c[0]).endsWith("servers.json"))).toHaveLength(3);
    } finally {
      read.mockRestore();
    }
  });

  test("a file rewritten in place with the same size within one timestamp tick is read again", () => {
    for (let i = 0; i < 200; i++) {
      put(`https://a${String(i % 10)}.example`);
      expect(readServerStore(dir).servers.a.url).toBe(`https://a${String(i % 10)}.example`);
      put(`https://a${String((i + 1) % 10)}.example`);
      expect(readServerStore(dir).servers.a.url).toBe(`https://a${String((i + 1) % 10)}.example`);
    }
  });

  test("a caller that edits what it read does not change what the next one reads", () => {
    put("https://a.example");
    const mine = readServerStore(dir);
    mine.servers.a.url = "https://changed.example";
    mine.rules.push({ path_prefix: "/z", server: "a" });
    const next = readServerStore(dir);
    expect(next.servers.a.url).toBe("https://a.example");
    expect(next.rules).toEqual([]);
  });

  test("the file removed or torn is seen at once", () => {
    put("https://a.example");
    expect(readServerStore(dir).servers.a).toBeDefined();
    fs.rmSync(serversPath(dir));
    expect(readServerStore(dir)).toEqual({ servers: {}, rules: [], problems: [] });
    fs.writeFileSync(serversPath(dir), "{");
    expect(readServerStore(dir).unreadable).toBe(true);
  });

  test("the validation problems follow the default's address asked for, not the first one cached", () => {
    put("https://me.example");
    expect(readServerStore(dir, "https://other.example").problems).toEqual([]);
    expect(readServerStore(dir, "https://me.example").problems).not.toEqual([]);
  });
});

describe("a token is for the origin it was issued by", () => {
  const stored = () => storedFromBearer("work-bearer-1");

  test("a stored token is read for the address it was issued to", () => {
    expect(storedToken({ url: "https://convex.work.example", auth_token: stored(), token_origin: "https://convex.work.example" })).toBe("work-bearer-1");
    // No recorded origin (a file written by hand, or before login recorded one) is not an origin the token may go to.
    expect(storedToken({ url: "https://convex.work.example", auth_token: stored() })).toBeUndefined();
    expect(storedToken({ url: "https://convex.work.example" })).toBeUndefined();
  });

  test("a url edited since the sign-in is another origin, and the old token is not read for it", () => {
    const entry = { url: "https://convex.other.example", auth_token: stored(), token_origin: "https://convex.work.example" };
    expect(storedToken(entry)).toBeUndefined();
    // A port or a scheme is another origin too; a trailing slash or a default port is not.
    expect(storedToken({ ...entry, url: "https://convex.work.example:8443" })).toBeUndefined();
    expect(storedToken({ ...entry, url: "https://convex.work.example:443/" })).toBe("work-bearer-1");
  });

  test("the origin survives a round trip, and a rewrite of the file does not stamp one onto a token that has none", () => {
    const dirs = fs.mkdtempSync(path.join(os.tmpdir(), "servers-origin-"));
    try {
      writeServerStore({ servers: { work: { url: "https://convex.work.example", auth_token: stored(), token_origin: "https://convex.work.example" }, hand: { url: "https://convex.hand.example", auth_token: stored() } }, rules: [] }, dirs);
      const read = readServerStore(dirs);
      expect(read.servers.work.token_origin).toBe("https://convex.work.example");
      expect(read.servers.hand.token_origin).toBeUndefined();
      expect(updateStoredServer("hand", { team_id: "t1" }, dirs)).toBe(true);
      expect(readServerStore(dirs).servers.hand.token_origin).toBeUndefined();
    } finally {
      fs.rmSync(dirs, { recursive: true, force: true });
    }
  });
});
