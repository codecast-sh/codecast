import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_SERVER, canonicalFolder, prefixError, resolveServerForFolder, validateServerRules } from "./rules.js";

const rules = (...rows: Array<[string, string]>) => rows.map(([path_prefix, server]) => ({ path_prefix, server }));
const urls = (o: Record<string, string>) => new Map(Object.entries(o));

describe("resolveServerForFolder", () => {
  const r = rules(["/work", "work"], ["/work/oss", "default"], ["/work/oss/mirror", "mirror"]);

  test("a folder no rule covers goes to the default server", () => {
    expect(resolveServerForFolder(r, "/home/me/play")).toBe(DEFAULT_SERVER);
    expect(resolveServerForFolder([], "/work/app")).toBe(DEFAULT_SERVER);
    expect(resolveServerForFolder(r, undefined)).toBe(DEFAULT_SERVER);
  });

  test("the folder itself and everything under it follow the rule", () => {
    expect(resolveServerForFolder(r, "/work")).toBe("work");
    expect(resolveServerForFolder(r, "/work/app/src")).toBe("work");
  });

  test("the longest matching prefix wins, whatever order the rules are written in", () => {
    expect(resolveServerForFolder(r, "/work/oss/lib")).toBe(DEFAULT_SERVER);
    expect(resolveServerForFolder(r, "/work/oss/mirror/x")).toBe("mirror");
    expect(resolveServerForFolder([...r].reverse(), "/work/oss/mirror/x")).toBe("mirror");
  });

  test("a sibling that only shares a name prefix is not under the rule", () => {
    expect(resolveServerForFolder(r, "/work-old/app")).toBe(DEFAULT_SERVER);
    expect(resolveServerForFolder(r, "/workshop")).toBe(DEFAULT_SERVER);
  });

  test("a trailing slash on the rule or the folder makes no difference", () => {
    expect(resolveServerForFolder(rules(["/work/", "work"]), "/work/app/")).toBe("work");
  });

  test("a symlinked spelling of a folder resolves like the folder", () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rules-link-")));
    try {
      fs.mkdirSync(path.join(dir, "real", "app"), { recursive: true });
      fs.symlinkSync(path.join(dir, "real"), path.join(dir, "link"));
      const only = rules([path.join(dir, "real"), "work"]);
      expect(resolveServerForFolder(only, path.join(dir, "link", "app"))).toBe("work");
      expect(canonicalFolder(path.join(dir, "link"))).toBe(path.join(dir, "real"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("~ in a rule means the home folder", () => {
    const home = process.env.HOME || os.homedir();
    expect(resolveServerForFolder(rules(["~/work", "work"]), path.join(home, "work", "app"))).toBe("work");
  });
});

describe("validateServerRules", () => {
  const servers = urls({ work: "https://convex.work.example", lab: "https://convex.lab.example" });

  test("a consistent set is accepted", () => {
    expect(validateServerRules(servers, rules(["/work", "work"], ["/work/oss", "default"]), "https://convex.me.example")).toEqual([]);
  });

  test("two rules for one folder are refused, even for the same server and even spelled differently", () => {
    expect(validateServerRules(servers, rules(["/work", "work"], ["/work", "lab"]))[0]).toMatch(/two rules for \/work/);
    expect(validateServerRules(servers, rules(["/work", "work"], ["/work/", "work"]))[0]).toMatch(/two rules for \/work/);
  });

  test("a rule for a server that is not stored is refused", () => {
    expect(validateServerRules(servers, rules(["/x", "nope"]))[0]).toMatch(/names server nope, which is not stored/);
  });

  test("the default server needs no entry", () => {
    expect(validateServerRules(servers, rules(["/x", DEFAULT_SERVER]))).toEqual([]);
  });

  test("two servers on one origin, or one on the default's origin, are refused", () => {
    expect(validateServerRules(urls({ a: "https://x.example/", b: "https://X.example:443" }), [])[0]).toMatch(/both https:\/\/x.example/);
    expect(validateServerRules(urls({ a: "https://me.example" }), [], "https://me.example/api")[0]).toMatch(/default and a are both/);
  });

  test("a server cannot be named default, or have an unusable name", () => {
    expect(validateServerRules(urls({ default: "https://x.example" }), [])[0]).toMatch(/is the server config.json's convex_url names/);
    expect(validateServerRules(urls({ "bad name": "https://x.example" }), [])[0]).toMatch(/server names are/);
  });

  test("a rule on / or on a relative folder is refused", () => {
    expect(prefixError("/")).toMatch(/would cover every folder/);
    expect(prefixError("work")).toMatch(/not an absolute folder/);
    expect(prefixError("")).toMatch(/needs a folder/);
  });
});
