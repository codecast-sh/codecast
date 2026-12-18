import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AccessHeadersError, defaultHeadersCliDeps, serverOrigin, type HeadersCliDeps, runHeadersLs, runHeadersRm, runHeadersSet } from "./accessHeadersCommand.js";
import { MANAGED_PREFS_ENV, resetManagedPolicyCache } from "./config/managedPolicy.js";
import { ACCESS_HEADERS_FILE, readAccessHeaders } from "./accessHeadersStore.js";

// Fake values, built at run time: no real token shape lives in the source.
const SECRET = ["secret", Buffer.from("proxy-token-0123456789").toString("hex")].join("-");
const SERVER = "https://convex.example.com";

let dir: string;
let lines: string[];
let prompts: string[];
const deps = (value = SECRET, configured: string | null = `${SERVER}/some/path`): HeadersCliDeps => ({
  configDir: () => dir,
  configuredServer: () => configured ?? undefined,
  readValue: async (prompt) => (prompts.push(prompt), value),
  log: (line) => void lines.push(line),
});
const file = () => path.join(dir, ACCESS_HEADERS_FILE);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-ah-cmd-"));
  lines = [];
  prompts = [];
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("cast server headers", () => {
  test("set stores the pair for the configured server's origin in a 0600 file, and prints neither value nor file", async () => {
    await runHeadersSet("CF-Access-Client-Secret", {}, deps());
    expect(readAccessHeaders(dir).get(SERVER)).toEqual([{ name: "CF-Access-Client-Secret", value: SECRET }]);
    if (process.platform !== "win32") expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
    expect([...lines, ...prompts].join("\n")).not.toContain(SECRET);
    expect(lines.join("\n")).toContain(`Saved CF-Access-Client-Secret for ${SERVER}.`);
  });

  test("the value is never in config.json: set does not create or touch it", async () => {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ convex_url: SERVER }));
    await runHeadersSet("CF-Access-Client-Secret", {}, deps());
    expect(fs.readFileSync(path.join(dir, "config.json"), "utf-8")).not.toContain(SECRET);
    expect(fs.readdirSync(dir).sort()).toEqual([ACCESS_HEADERS_FILE, "config.json"]);
  });

  test("--server picks the origin, a second name joins the first and the same name replaces it", async () => {
    await runHeadersSet("CF-Access-Client-Id", { server: "https://other.example.com:8443/x" }, deps("one"));
    await runHeadersSet("CF-Access-Client-Secret", { server: "https://other.example.com:8443" }, deps("two"));
    await runHeadersSet("cf-access-client-id", { server: "https://other.example.com:8443" }, deps("three"));
    expect(readAccessHeaders(dir).get("https://other.example.com:8443")).toEqual([
      { name: "CF-Access-Client-Secret", value: "two" },
      { name: "cf-access-client-id", value: "three" },
    ]);
  });

  test("refusals name the problem and never the value", async () => {
    const fail = async (run: () => Promise<void>) => (await run().then(() => null, (e: unknown) => e)) as Error;
    const names = await fail(() => runHeadersSet("Authorization", {}, deps()));
    expect(names).toBeInstanceOf(AccessHeadersError);
    const empty = await fail(() => runHeadersSet("X-Token", {}, deps("")));
    const control = await fail(() => runHeadersSet("X-Token", {}, deps(`${SECRET}\u0007`)));
    const noServer = await fail(() => runHeadersSet("X-Token", {}, deps(SECRET, null)));
    const badServer = await fail(() => runHeadersSet("X-Token", { server: "ftp://nope" }, deps()));
    for (const err of [names, empty, control, noServer, badServer]) {
      expect(err).toBeInstanceOf(AccessHeadersError);
      expect(err.message).not.toContain(SECRET);
    }
    expect(fs.existsSync(file())).toBe(false);
  });

  test("a server that is not https is refused before any value is asked for, except one on this machine", async () => {
    for (const server of ["http://convex.example.com", "http://convex.example.com:3210", "http://10.0.0.5", "http://localhost.example.com"]) {
      const err = (await runHeadersSet("X-Token", { server }, deps()).then(() => null, (e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(AccessHeadersError);
      expect(err.message).toContain("https");
      expect(err.message).not.toContain(SECRET);
    }
    expect(prompts).toEqual([]);
    expect(fs.existsSync(file())).toBe(false);
    for (const server of ["http://127.0.0.1:3210", "http://localhost:3210", "http://[::1]:3210", "http://localhost"]) {
      await runHeadersSet("X-Token", { server }, deps());
    }
    expect([...readAccessHeaders(dir).keys()].sort()).toEqual(["http://127.0.0.1:3210", "http://[::1]:3210", "http://localhost", "http://localhost:3210"]);
  });

  test("the restart hint comes with the first header only, because a daemon that has the file reads it again as it changes", async () => {
    await runHeadersSet("CF-Access-Client-Id", {}, deps("one"));
    expect(lines.filter((l) => l.includes("cast restart"))).toHaveLength(1);
    lines = [];
    await runHeadersSet("CF-Access-Client-Secret", {}, deps("two"));
    await runHeadersRm("CF-Access-Client-Id", {}, deps());
    expect(lines.some((l) => l.includes("cast restart"))).toBe(false);
  });

  test("a hand-edited http origin that is not on this machine is not read, and an https or loopback one is", () => {
    const entry = [{ name: "X-Token", value: SECRET }];
    fs.writeFileSync(file(), JSON.stringify({ version: 1, servers: {
      "http://convex.example.com": entry, "http://10.0.0.5:3210": entry, "HTTP://Convex.Example.com:80/x": entry,
      "https://convex.example.com": entry, "http://127.0.0.1:3210": entry, "http://[::1]": entry, "http://localhost.example.com": entry,
    } }));
    expect([...readAccessHeaders(dir).keys()].sort()).toEqual(["http://127.0.0.1:3210", "http://[::1]", "https://convex.example.com"]);
  });

  test("a rewrite says which hand-edited http entry it drops, by origin only", async () => {
    const entry = [{ name: "X-Token", value: SECRET }];
    fs.writeFileSync(file(), JSON.stringify({ version: 1, servers: { "http://convex.example.com": entry, [SERVER]: entry } }));
    await runHeadersSet("X-Other", {}, deps("other"));
    expect(lines.filter((l) => l.startsWith("Dropped"))).toEqual(["Dropped the headers for http://convex.example.com: an http address off this machine would send them in clear text."]);
    expect(lines.join("\n")).not.toContain(SECRET);
    lines = [];
    await runHeadersRm("X-Other", {}, deps());
    expect(lines.some((l) => l.startsWith("Dropped"))).toBe(false);
  });

  test("a state directory made for the file is private to its owner", async () => {
    if (process.platform === "win32") return;
    const fresh = path.join(dir, "fresh", ".codecast");
    await runHeadersSet("X-Token", {}, { ...deps(), configDir: () => fresh });
    expect(fs.statSync(fresh).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(fresh, ACCESS_HEADERS_FILE)).mode & 0o777).toBe(0o600);
  });

  test("ls prints origins and names only, as text or JSON", async () => {
    await runHeadersSet("CF-Access-Client-Id", {}, deps("id-value-1234"));
    await runHeadersSet("CF-Access-Client-Secret", {}, deps());
    lines = [];
    await runHeadersLs({}, deps());
    expect(lines).toEqual([SERVER, "  CF-Access-Client-Id", "  CF-Access-Client-Secret"]);
    lines = [];
    await runHeadersLs({ json: true }, deps());
    expect(JSON.parse(lines[0]!)).toEqual({ servers: [{ origin: SERVER, names: ["CF-Access-Client-Id", "CF-Access-Client-Secret"] }] });
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines.join("\n")).not.toContain("id-value-1234");
  });

  test("rm removes one name, and the file when the last goes", async () => {
    await runHeadersSet("CF-Access-Client-Id", {}, deps("one"));
    await runHeadersSet("CF-Access-Client-Secret", {}, deps("two"));
    await runHeadersRm("cf-access-client-id", {}, deps());
    expect(readAccessHeaders(dir).get(SERVER)).toEqual([{ name: "CF-Access-Client-Secret", value: "two" }]);
    await runHeadersRm("CF-Access-Client-Secret", {}, deps());
    expect(fs.existsSync(file())).toBe(false);
    lines = [];
    await runHeadersRm("CF-Access-Client-Secret", {}, deps());
    expect(lines).toEqual([`No header named CF-Access-Client-Secret is set for ${SERVER}.`]);
  });
});

describe("the server a command acts on when --server is not given", () => {
  const saved = { prefs: process.env[MANAGED_PREFS_ENV], dir: process.env.CODECAST_DIR };
  beforeEach(() => {
    process.env.CODECAST_DIR = dir;
    process.env[MANAGED_PREFS_ENV] = path.join(dir, "managed.json");
    resetManagedPolicyCache();
  });
  afterEach(() => {
    for (const [k, v] of [[MANAGED_PREFS_ENV, saved.prefs], ["CODECAST_DIR", saved.dir]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetManagedPolicyCache();
  });

  test("is the managed policy's server over config.json's, as the daemon reads it", () => {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ convex_url: "https://own.example.com" }));
    expect(serverOrigin(undefined, defaultHeadersCliDeps)).toBe("https://own.example.com");
    fs.writeFileSync(path.join(dir, "managed.json"), JSON.stringify({ ServerURL: "https://managed.example.com" }));
    resetManagedPolicyCache();
    expect(serverOrigin(undefined, defaultHeadersCliDeps)).toBe("https://managed.example.com");
    // A machine whose only server is the managed one has no config.json at all.
    fs.rmSync(path.join(dir, "config.json"));
    resetManagedPolicyCache();
    expect(serverOrigin(undefined, defaultHeadersCliDeps)).toBe("https://managed.example.com");
  });
});
