import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allocateVersion, compareVersions, nextVersion, seenVersions } from "./cli-release-version";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "cli-version-")); dirs.push(d); return d; };

describe("nextVersion: one past the highest any release used", () => {
  test("compares by number, not text, and reads past a v prefix and junk", () => {
    expect(nextVersion(["v1.1.9", "v1.1.10", "1.0.99", "v2-beta", null])).toBe("1.1.11");
    expect(compareVersions("1.10.0", "1.9.99")).toBeGreaterThan(0);
  });
  test("gaps are fine: a version taken and never published still counts", () => {
    expect(nextVersion(["v1.1.533", "1.1.531", "1.1.540"])).toBe("1.1.541");
  });
  test("with nothing to count from, it refuses rather than starting at zero", () => {
    expect(() => nextVersion(["", undefined])).toThrow("no release version");
  });
});

describe("seenVersions: the tags on GitHub and latest.json", () => {
  test("reads ls-remote's refs and latest.json's version", () => {
    const ls = `${"a".repeat(40)}\trefs/tags/v1.1.5\n${"b".repeat(40)}\trefs/tags/v1.1.6\n`;
    expect(seenVersions(ls, JSON.stringify({ version: "1.1.7" }))).toEqual(["v1.1.5", "v1.1.6", "1.1.7"]);
    expect(seenVersions("", "not json")).toEqual([]);
  });
});

describe("allocateVersion: the Mac's high-water mark", () => {
  test("a version handed out and not yet tagged still counts for the next cut", () => {
    const mark = join(tmp(), "mark");
    expect(allocateVersion(mark, ["v1.1.5", "1.1.5"])).toBe("1.1.6");
    // The first cut has not tagged or published yet: the next one still moves past it.
    expect(allocateVersion(mark, ["v1.1.5", "1.1.5"])).toBe("1.1.7");
    expect(readFileSync(mark, "utf-8").trim()).toBe("1.1.7");
  });
  test("a newer tag from elsewhere (GitHub's fallback) moves it past the mark", () => {
    const mark = join(tmp(), "mark");
    writeFileSync(mark, "1.1.7\n");
    expect(allocateVersion(mark, ["v1.1.9"])).toBe("1.1.10");
  });
  test("a dry run uses the number without taking it", () => {
    const mark = join(tmp(), "mark");
    expect(allocateVersion(mark, ["v1.1.5"], false)).toBe("1.1.6");
    expect(allocateVersion(mark, ["v1.1.5"], false)).toBe("1.1.6");
  });

  test("concurrent releases on one Mac each take their own version under the lock", async () => {
    const dir = tmp();
    const worker = join(dir, "worker.ts");
    writeFileSync(worker, `
import { acquireLock, allocateVersion } from ${JSON.stringify(join(import.meta.dir, "cli-release-version.ts"))};
const release = await acquireLock(${JSON.stringify(join(dir, "lock"))}, () => {}, 5);
// Read, think, write: without the lock two would read the same mark.
const v = allocateVersion(${JSON.stringify(join(dir, "mark"))}, ["v1.1.5"]);
await Bun.sleep(20);
release();
console.log(v);
`);
    const procs = Array.from({ length: 6 }, () => Bun.spawn(["bun", worker], { stdout: "pipe" }));
    const versions = await Promise.all(procs.map(async (p) => (await new Response(p.stdout).text()).trim()));
    expect(new Set(versions).size).toBe(6);
    expect(versions.sort(compareVersions)).toEqual(["1.1.6", "1.1.7", "1.1.8", "1.1.9", "1.1.10", "1.1.11"]);
  }, 30_000);

  test("a lock left by a process that died is taken over", async () => {
    const dir = tmp();
    const { acquireLock } = await import("./cli-release-version");
    const dead = Bun.spawn(["true"]);
    await dead.exited;
    writeFileSync(join(dir, "lock"), `${dead.pid}\n`);
    const release = await acquireLock(join(dir, "lock"), () => { throw new Error("waited on a dead holder"); }, 5);
    expect(readFileSync(join(dir, "lock"), "utf-8").trim()).toBe(String(process.pid));
    release();
  });
});
