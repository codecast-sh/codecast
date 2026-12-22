import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";
import { pointCodecastDir } from "./test-helpers/codecastDir";
import { loadScaledMs } from "./test-helpers/machineLoad";
import { MAX_USAGE_SOURCES, listUsageSources, readUsageSources, removeUsageSource, setUsageSource, usageSourcesPath } from "./usageSources";

/** How many sources each of the two writers in the lock test holds (both halves fit under the cap), and how often it fills its half. */
const HALF = 9;
const ROUNDS = 6;
const KEY = ["usage", "source", "key", "0123456789"].join("-");

describe("usage source store", () => {
  let dir: string;
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.CODECAST_DIR;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-sources-"));
    pointCodecastDir(dir);
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const write = (sources: unknown) => fs.writeFileSync(usageSourcesPath(), JSON.stringify({ version: 1, sources }));

  test("the file is the config dir's usage-sources.json, readable by its owner only, including after a removal", () => {
    setUsageSource("mine", { url: "https://usage.example.com/v1", key: KEY, maps_to: { kind: "agent", id: "codex" } });
    expect(usageSourcesPath()).toBe(path.join(dir, "usage-sources.json"));
    expect(fs.statSync(usageSourcesPath()).mode & 0o777).toBe(0o600);
    fs.chmodSync(usageSourcesPath(), 0o644);
    setUsageSource("other", { url: "http://localhost:8787/u", maps_to: { kind: "profile", id: "go" } });
    expect(fs.statSync(usageSourcesPath()).mode & 0o777).toBe(0o600);
    removeUsageSource("other");
    expect(fs.statSync(usageSourcesPath()).mode & 0o777).toBe(0o600);
  });

  test("listing never carries a key, only whether one is set", () => {
    setUsageSource("a", { url: "https://usage.example.com/v1", key: KEY, maps_to: { kind: "agent", id: "codex" } }, 1000);
    setUsageSource("b", { url: "http://localhost:8787/u", maps_to: { kind: "profile", id: "go" } }, 2000);
    const { sources } = listUsageSources();
    expect(sources).toEqual([
      { name: "a", url: "https://usage.example.com/v1", maps_to: { kind: "agent", id: "codex" }, has_key: true, set_at: 1000 },
      { name: "b", url: "http://localhost:8787/u", maps_to: { kind: "profile", id: "go" }, has_key: false, set_at: 2000 },
    ]);
    expect(JSON.stringify(sources)).not.toContain(KEY);
    // the daemon's read does hold it
    expect(readUsageSources().sources.find((s) => s.name === "a")?.key).toBe(KEY);
  });

  test("set refuses a bad name, URL, key or mapping without echoing the key or URL, and stores nothing", () => {
    const base = { url: "https://usage.example.com/v1", maps_to: { kind: "agent" as const, id: "codex" } };
    expect(() => setUsageSource("Bad Name", base)).toThrow("valid source name");
    expect(() => setUsageSource("_x", base)).toThrow("valid source name");
    expect(() => setUsageSource("a", { ...base, url: "http://example.com/u" })).toThrow("http is only allowed");
    expect(() => setUsageSource("a", { ...base, key: "short" })).toThrow("does not look like a key");
    expect(() => setUsageSource("a", { ...base, maps_to: { kind: "agent", id: "no spaces allowed" } })).toThrow("valid agent or profile");
    expect(fs.existsSync(usageSourcesPath())).toBe(false);
    try {
      setUsageSource("a", { ...base, key: "has space in it!" });
    } catch (err) {
      expect((err as Error).message).not.toContain("has space");
    }
  });

  test("a second set of one name replaces it, and the number of sources is capped", () => {
    setUsageSource("a", { url: "https://one.example.com/u", maps_to: { kind: "agent", id: "codex" } });
    setUsageSource("a", { url: "https://two.example.com/u", maps_to: { kind: "agent", id: "codex" } });
    expect(listUsageSources().sources.map((s) => s.url)).toEqual(["https://two.example.com/u"]);
    for (let i = 1; i < MAX_USAGE_SOURCES; i++) setUsageSource(`s${i}`, { url: "https://x.example.com/u", maps_to: { kind: "agent", id: "codex" } });
    expect(() => setUsageSource("one-too-many", { url: "https://x.example.com/u", maps_to: { kind: "agent", id: "codex" } })).toThrow("at most");
    setUsageSource("a", { url: "https://three.example.com/u", maps_to: { kind: "agent", id: "codex" } });
  });

  test("remove says whether there was one, and a name like a prototype property is none", () => {
    setUsageSource("a", { url: "https://usage.example.com/v1", maps_to: { kind: "agent", id: "codex" } });
    expect(removeUsageSource("a")).toBe(true);
    expect(removeUsageSource("a")).toBe(false);
    expect(removeUsageSource("toString")).toBe(false);
  });

  test("an entry the code cannot use is kept with a problem, never dropped", () => {
    write({
      plain: { url: "https://usage.example.com/v1", maps_to: { kind: "agent", id: "codex" }, set_at: 5 },
      "bad-url": { url: "http://example.com/u", maps_to: { kind: "agent", id: "codex" } },
      "bad-map": { url: "https://usage.example.com/v1", maps_to: { kind: "rocket", id: "x" } },
      "bad-key": { url: "https://usage.example.com/v1", key: "x", maps_to: { kind: "agent", id: "codex" } },
      junk: 12,
      "Bad Name": { url: "https://usage.example.com/v1", maps_to: { kind: "agent", id: "codex" } },
    });
    const by = Object.fromEntries(listUsageSources().sources.map((s) => [s.name, s]));
    expect(Object.keys(by).sort()).toEqual(["Bad Name", "bad-key", "bad-map", "bad-url", "junk", "plain"]);
    expect(by.plain!.problem).toBeUndefined();
    expect(by["bad-url"]!.problem).toContain("http is only allowed");
    expect(by["bad-url"]!.url).toBe("");
    expect(by["bad-map"]!.problem).toContain("maps to nothing readable");
    expect(by["bad-key"]!.problem).toContain("not a usable key");
    expect(by.junk!.problem).toContain("not readable");
    expect(by["Bad Name"]!.problem).toContain("not a valid name");
  });

  test("a file that does not parse is reported, and a write refuses to replace it", () => {
    fs.writeFileSync(usageSourcesPath(), "{ not json");
    expect(readUsageSources()).toMatchObject({ sources: [], unreadable: expect.stringContaining("not a usable usage sources file") });
    expect(() => setUsageSource("a", { url: "https://usage.example.com/v1", maps_to: { kind: "agent", id: "codex" } })).toThrow("not readable");
    expect(() => removeUsageSource("a")).toThrow("not readable");
    expect(fs.readFileSync(usageSourcesPath(), "utf8")).toBe("{ not json");
    // a wrong shape is the same
    fs.writeFileSync(usageSourcesPath(), JSON.stringify({ sources: [1] }));
    expect(readUsageSources().unreadable).toBeDefined();
  });

  test("a write keeps the entries it did not touch exactly as they were, even the unreadable ones", () => {
    write({ junk: 12, keep: { url: "https://usage.example.com/v1", maps_to: { kind: "agent", id: "codex" }, set_at: 7, extra: "kept" } });
    setUsageSource("new", { url: "https://other.example.com/u", maps_to: { kind: "agent", id: "codex" } });
    const raw = JSON.parse(fs.readFileSync(usageSourcesPath(), "utf8")).sources;
    expect(raw.junk).toBe(12);
    expect(raw.keep.extra).toBe("kept");
    expect(Object.keys(raw).sort()).toEqual(["junk", "keep", "new"]);
  });

  test("a file of another version is unreadable and is left as it is, and so is one with no version", () => {
    for (const doc of [{ version: 2, sources: { gw: { url: "https://usage.example.com/v1", maps_to: { kind: "agent", id: "codex" } } } }, { sources: {} }]) {
      fs.writeFileSync(usageSourcesPath(), JSON.stringify(doc));
      const before = fs.readFileSync(usageSourcesPath(), "utf8");
      expect(readUsageSources().unreadable).toBeDefined();
      expect(() => setUsageSource("n", { url: "https://usage.example.com/v1", maps_to: { kind: "agent", id: "codex" } })).toThrow("not readable");
      expect(() => removeUsageSource("gw")).toThrow("not readable");
      expect(fs.readFileSync(usageSourcesPath(), "utf8")).toBe(before);
    }
  });

  test("a write gives back the top-level fields it does not know", () => {
    fs.writeFileSync(usageSourcesPath(), JSON.stringify({ version: 1, note: "mine", sources: {} }));
    setUsageSource("a", { url: "https://usage.example.com/v1", maps_to: { kind: "agent", id: "codex" } });
    removeUsageSource("zzz");
    setUsageSource("b", { url: "https://usage.example.com/v1", maps_to: { kind: "agent", id: "codex" } });
    expect(JSON.parse(fs.readFileSync(usageSourcesPath(), "utf8"))).toMatchObject({ version: 1, note: "mine", sources: { a: {}, b: {} } });
  });

  test("two commands writing at the same time lose no entry", async () => {
    // Each process fills and empties its half of the list over and over and looks after every write that what it wrote before is
    // still there: without the lock the other process's write drops some of it. They start together, once both have loaded.
    const script = path.join(dir, "adder.ts");
    fs.writeFileSync(script, `import * as fs from "fs";
import { listUsageSources, removeUsageSource, setUsageSource } from ${JSON.stringify(path.join(import.meta.dir, "usageSources.ts"))};
const [prefix, other] = [process.argv[2]!, process.argv[3]!];
const own = () => listUsageSources().sources.map((s) => s.name).filter((n) => n.startsWith(prefix)).length;
fs.writeFileSync(${JSON.stringify(dir)} + "/ready-" + prefix, "");
while (!fs.existsSync(${JSON.stringify(dir)} + "/ready-" + other)) Bun.sleepSync(1);
for (let round = 0; round < ${ROUNDS}; round++) {
  for (let i = 0; i < ${HALF}; i++) {
    setUsageSource(prefix + i, { url: "https://usage.example.com/v1", maps_to: { kind: "agent", id: "codex" } });
    if (own() !== i + 1) process.exit(3);
  }
  if (round < ${ROUNDS} - 1) for (let i = 0; i < ${HALF}; i++) removeUsageSource(prefix + i);
}
`);
    const run = (prefix: string, other: string) => new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [script, prefix, other], { env: { ...process.env, CODECAST_DIR: dir }, stdio: "ignore" });
      child.on("exit", resolve);
    });
    expect(await Promise.all([run("a", "b"), run("b", "a")])).toEqual([0, 0]);
    const names = (prefix: string) => Array.from({ length: HALF }, (_, i) => `${prefix}${i}`);
    expect(listUsageSources().sources.map((s) => s.name).sort()).toEqual([...names("a"), ...names("b")].sort());
  }, loadScaledMs(60_000));
});
