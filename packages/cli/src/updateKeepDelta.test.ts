// Older kept programs become differences to a base: what goes, what stays, and that every version comes back. Real
// gzip and zstd on small made-up programs in a throwaway folder.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { execFileSync } from "./proc.js";
import { nodeUpdaterFs } from "@platform/cli-kit/update";
import { keepReplacedWhileHeld } from "./updateKeep.js";
import { keptFolder, shrinkOlderKept } from "./updateKeepDelta.js";

const common = randomBytes(200_000);
const program = (v: string) => Buffer.concat([Buffer.from(`#!/bin/sh\necho ${v}\nexit\n`), common, Buffer.from(v)]);
const BASE = "BASE-NEVER-DELETE-cast-v";

let dir: string, bin: string, exe: string, folder: string, said: string[], path: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cast-delta-"));
  bin = join(dir, "bin");
  exe = join(bin, "cast");
  folder = keptFolder(exe);
  mkdirSync(bin);
  said = [];
  path = process.env.PATH;
});
afterEach(() => {
  process.env.PATH = path;
  rmSync(dir, { recursive: true, force: true });
});

const gz = (v: string) => join(bin, `cast.backup-v${v}.gz`);
const keep = (...versions: string[]) => versions.forEach((v) => writeFileSync(gz(v), gzipSync(program(v))));
const withBase = (v: string) => { mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, `${BASE}${v}.gz`), gzipSync(program(v))); };
const kept = () => readdirSync(bin).sort();
const stored = () => readdirSync(folder).filter((f) => f !== "SHA256SUMS").sort();
const shrink = (opts?: Parameters<typeof shrinkOlderKept>[2]) => shrinkOlderKept(exe, (line) => void said.push(line), opts);
/** Puts a stand-in for a tool first on the PATH. */
function tool(name: string, script: string) {
  const tools = join(dir, "tools");
  mkdirSync(tools);
  const real = String(execFileSync("sh", ["-c", `command -v ${name}`])).trim();
  writeFileSync(join(tools, name), `#!/bin/sh\nREAL=${real}\n${script}\n`);
  chmodSync(join(tools, name), 0o755);
  process.env.PATH = `${tools}${delimiter}${path}`;
}

describe("the older programs a held machine keeps", () => {
  it("become differences to the base, all but the newest two, and each comes back with the command the update names", () => {
    withBase("1.2.0");
    keep("1.2.1", "1.2.2", "1.2.9", "1.2.10");
    shrink();
    expect(kept()).toEqual(["cast.backup-v1.2.10.gz", "cast.backup-v1.2.9.gz"]);
    expect(stored()).toEqual([`${BASE}1.2.0.gz`, "cast-v1.2.1.from-1.2.0.zst", "cast-v1.2.2.from-1.2.0.zst"]);
    expect(readFileSync(join(folder, "cast-v1.2.1.from-1.2.0.zst")).length).toBeLessThan(2_000);
    for (const [i, v] of ["1.2.2", "1.2.1"].entries()) {
      const at = join(dir, `back-${v}`);
      mkdirSync(at);
      execFileSync("sh", ["-c", said[i]!.split("To get it back: ")[1]!], { cwd: at, stdio: "ignore" });
      expect(readFileSync(join(at, `cast-v${v}`)).equals(program(v))).toBe(true);
      expect(String(execFileSync(join(at, `cast-v${v}`), [])).trim()).toBe(v);
    }
    expect(readFileSync(join(folder, "SHA256SUMS"), "utf8").trim().split("\n").map((l) => l.split(" ")[1])).toEqual(["base-v1.2.0", "cast-v1.2.2", "cast-v1.2.1"]);
  });

  it("stay as they are where nobody made the folder, or it has no base", () => {
    keep("1.2.1", "1.2.2", "1.2.3");
    shrink();
    expect(existsSync(folder)).toBe(false);
    mkdirSync(folder, { recursive: true });
    shrink();
    expect([kept().length, stored(), said]).toEqual([3, [], []]);
  });

  it("go a few at a time, and only files an update named, never one from before updates kept any", () => {
    withBase("1.2.0");
    keep("1.1.739", "1.2.0", "1.2.1", "1.2.1-2", "1.2.2", "1.2.3", "1.2.4", "1.2.5");
    const others = ["cast", "cast.keep-1.2.1", "cast.before-remote-release", "cast.backup-v1.2.1.gz.part", "cast.backup-v1.2.1-mine.gz", "other.backup-v1.2.1.gz"];
    others.forEach((name) => writeFileSync(join(bin, name), "x"));
    shrink();
    expect(kept()).toEqual([...others, ...["1.1.739", "1.2.0", "1.2.1", "1.2.4", "1.2.5"].map((v) => `cast.backup-v${v}.gz`)].sort());
    shrink();
    expect(kept()).not.toContain("cast.backup-v1.2.1.gz");
    expect(stored()).toContain("cast-v1.2.1-2.from-1.2.0.zst");
  });

  it("make the version the next base once the difference is large, and the old base stays", () => {
    withBase("1.2.0");
    keep("1.2.1", "1.2.2", "1.2.3", "1.2.4");
    shrink({ large: 10 });
    expect(stored().filter((f) => f.startsWith(BASE))).toEqual([`${BASE}1.2.0.gz`, `${BASE}1.2.1.gz`, `${BASE}1.2.2.gz`]);
    expect(gunzipSync(readFileSync(join(folder, `${BASE}1.2.1.gz`))).equals(program("1.2.1"))).toBe(true);
    keep("1.2.5");
    shrink();
    expect(stored()).toContain("cast-v1.2.3.from-1.2.2.zst");
  });

  it("go on after one that was ended midway, whose scratch files go", () => {
    withBase("1.2.0");
    keep("1.2.1", "1.2.2", "1.2.3");
    mkdirSync(join(folder, ".work"));
    writeFileSync(join(folder, ".work", "program"), "half");
    shrink();
    expect(stored()).toEqual([`${BASE}1.2.0.gz`, "cast-v1.2.1.from-1.2.0.zst"]);
  });

  it("stay whole without zstd, and nothing is left behind", () => {
    withBase("1.2.0");
    keep("1.2.1", "1.2.2", "1.2.3");
    tool("zstd", "exit 1");
    expect(() => shrink()).toThrow();
    expect([kept().length, stored()]).toEqual([3, [`${BASE}1.2.0.gz`]]);
  });

  it("stay whole when the difference comes out damaged, and nothing is left behind", () => {
    withBase("1.2.0");
    keep("1.2.1", "1.2.2", "1.2.3");
    tool("zstd", 'for o; do out=$o; done; case "$*" in *" -d "*|--version) exec "$REAL" "$@" ;; esac; "$REAL" "$@" && printf x > "$out"');
    shrink();
    expect([kept().length, stored()]).toEqual([3, [`${BASE}1.2.0.gz`]]);
    expect(said).toEqual([expect.stringMatching("Kept 1.2.1 whole, it could not be stored")]);
  });

  it("stay whole when the base is not what it was", () => {
    withBase("1.2.0");
    keep("1.2.1", "1.2.2", "1.2.3", "1.2.4");
    shrink();
    keep("1.2.5");
    writeFileSync(join(folder, `${BASE}1.2.0.gz`), gzipSync(program("other")));
    expect(() => shrink()).toThrow("base-v1.2.0 is not what SHA256SUMS says");
    expect(kept()).toEqual(["1.2.3", "1.2.4", "1.2.5"].map((v) => `cast.backup-v${v}.gz`));
  });

  it("go on past ones that never work, update after update", () => {
    withBase("1.2.0");
    keep("1.2.1", "1.2.2", "1.2.3", "1.2.4");
    writeFileSync(gz("1.2.1"), readFileSync(gz("1.2.1")).subarray(0, 5_000));
    writeFileSync(join(folder, "cast-v1.2.3.from-1.2.0.zst"), "another file");
    for (const next of ["1.2.5", "1.2.6", "1.2.7", "1.2.8"]) {
      keep(next);
      said = [];
      shrink();
      expect(said).toContainEqual(expect.stringMatching("Kept 1.2.1 whole"));
    }
    expect(kept()).toEqual(["1.2.1", "1.2.3", "1.2.7", "1.2.8"].map((v) => `cast.backup-v${v}.gz`));
    expect(readFileSync(join(folder, "cast-v1.2.3.from-1.2.0.zst"), "utf8")).toBe("another file");
  });

  for (const [what, large] of [["its difference", undefined], ["the next base", 10]] as const) {
    it(`goes only once ${what} and its name are on the disk`, () => {
      withBase("1.2.0");
      keep("1.2.1", "1.2.2", "1.2.3");
      for (const failing of ["file", "folder"]) {
        const synced: string[] = [];
        shrink({ large, sync: (file) => {
          synced.push(file);
          expect(existsSync(gz("1.2.1"))).toBe(true);
          if ((file === folder) === (failing === "folder")) throw new Error("the disk says no");
        } });
        expect(synced.at(-1) === folder).toBe(failing === "folder");
        expect(existsSync(gz("1.2.1"))).toBe(true);
        expect(said.at(-1)).toEndWith("the disk says no");
        // What the stopped try left would be taken up by the next one; begin from nothing here.
        for (const f of stored()) if (f.includes("1.2.1")) rmSync(join(folder, f));
      }
      shrink({ large });
      expect(existsSync(gz("1.2.1"))).toBe(false);
      expect(stored().length).toBe(2);
    });
  }

  it("are shrunk by the update that keeps a newer one, which still succeeds and says why when that fails", () => {
    withBase("1.2.0");
    keep("1.2.1", "1.2.2");
    const replaced = (v: string) => {
      writeFileSync(`${exe}.backup`, program(v));
      keepReplacedWhileHeld(nodeUpdaterFs, { binary: exe, running: v, version: () => v, held: () => "held", log: (line) => void said.push(line) }).unlinkSync(`${exe}.backup`);
    };
    replaced("1.2.3");
    expect(kept()).toEqual(["cast.backup-v1.2.2.gz", "cast.backup-v1.2.3.gz"]);
    appendFileSync(join(folder, `${BASE}1.2.0.gz`), "broken");
    replaced("1.2.4");
    expect(kept()).toEqual(["cast.backup-v1.2.2.gz", "cast.backup-v1.2.3.gz", "cast.backup-v1.2.4.gz"]);
    expect(said.at(-1)).toStartWith("An older kept version stays as it is: ");
  });
});
