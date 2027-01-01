// What an update does with the program file it replaces, on a host held for its records and on any other. Runs the real
// updater on a made-up program in a throwaway folder: no network, no real install.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { nodeUpdaterFs, sha256Hex } from "@platform/cli-kit/update";
import { execFileSync } from "./proc.js";
import { createCodecastUpdater, installedPath, RELEASE_BASE_URL } from "./update.js";
import { compressKept, keepReplacedWhileHeld } from "./updateKeep.js";

const program = (version: string) => `#!/bin/sh\necho ${version}\n`;

let dir: string, bin: string, exe: string, configDir: string | undefined, said: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cast-keep-"));
  bin = join(dir, "bin");
  exe = join(bin, "codecast");
  mkdirSync(bin);
  install("1.2.3");
  configDir = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = join(dir, "state");
  mkdirSync(process.env.CODECAST_DIR);
  said = [];
});
afterEach(() => {
  if (configDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = configDir;
  rmSync(dir, { recursive: true, force: true });
});

function install(version: string, file = exe) {
  writeFileSync(file, program(version));
  chmodSync(file, 0o755);
}
const hold = (text: string) => writeFileSync(join(process.env.CODECAST_DIR!, "host-trees.json"), text);
const HELD = JSON.stringify({ hold: { host: "kept for its records" } });
const files = () => readdirSync(bin).filter((f) => f !== "cast").sort();
const unpacked = (file: string) => gunzipSync(readFileSync(file)).toString();
const keptLines = () => said.filter((line) => line.startsWith("Kept"));

/** An update from a process on `running` to `to`. */
async function update(to: string, running = "1.2.3") {
  const bytes = new TextEncoder().encode(program(to));
  const manifest = { version: to, released: "", binaries: { "linux-x64": { url: `${RELEASE_BASE_URL}/codecast-linux-x64`, sha256: await sha256Hex(bytes) } } };
  return createCodecastUpdater({
    currentVersion: running, stateDir: join(dir, "state"), execPath: exe, platform: "linux", arch: "x64", manifestSigning: undefined, verifyPlatformSignature: undefined,
    fetch: (async () => Response.json(manifest)) as unknown as typeof fetch,
    download: async (_url, dest) => writeFileSync(dest, bytes),
    log: (line) => void said.push(line),
  }).performUpdate();
}

describe("the program file an update replaces", () => {
  it("is deleted, and nothing is said, while nothing holds the host", async () => {
    expect(await update("1.2.4")).toEqual({ success: true, version: "1.2.4" });
    expect(files()).toEqual(["codecast"]);
    hold(JSON.stringify({ hold: { paths: ["/srv/some-tree"] } }));
    expect((await update("1.2.5")).success).toBe(true);
    expect(files()).toEqual(["codecast"]);
    expect(said.filter((line) => /kept/i.test(line))).toEqual([]);
  });

  it("is kept under its version on a held host until the next update keeps a newer one, and the update says both", async () => {
    hold(HELD);
    expect(await update("1.2.4")).toEqual({ success: true, version: "1.2.4" });
    expect(files()).toEqual(["codecast", "codecast.backup-v1.2.3.gz"]);
    expect(await update("1.2.5", "1.2.4")).toEqual({ success: true, version: "1.2.5" });
    expect(files()).toEqual(["codecast", "codecast.backup-v1.2.4.gz"]);
    expect(readFileSync(exe, "utf8")).toBe(program("1.2.5"));
    expect(unpacked(`${exe}.backup-v1.2.4.gz`)).toBe(program("1.2.4"));
    expect(said).toContain("Deleted the older kept versions, which can be downloaded again: 1.2.3");
    expect(keptLines().map((line) => line.split(". To go back")[0])).toEqual(["1.2.3", "1.2.4"].map((v) => `Kept the replaced program file as ${exe}.backup-v${v}.gz: on this host's never-touch list: kept for its records`));
  });

  it("is kept, with every one before it, when the hold cannot be read", async () => {
    hold("{ not json");
    install("1.2.2", `${exe}.backup-v1.2.2`);
    expect((await update("1.2.4")).success).toBe(true);
    expect(files()).toEqual(["codecast", "codecast.backup-v1.2.2", "codecast.backup-v1.2.3.gz"]);
    expect(keptLines()[0]).toContain("cannot be read");
  });

  it("carries the version the file is, not the older one of the process that updates it", async () => {
    hold(HELD);
    await update("1.2.4", "1.0.0");
    expect(files()).toEqual(["codecast", "codecast.backup-v1.2.3.gz"]);
  });

  it("carries the updating process's version when the file does not say its own", async () => {
    hold(HELD);
    writeFileSync(exe, "#!/bin/sh\nexit 1\n");
    await update("1.2.4");
    expect(files()).toEqual(["codecast", "codecast.backup-v1.2.3.gz"]);
  });

  it("never writes over one kept before, and treats a backup a stopped update left like any other", async () => {
    hold(HELD);
    install("1.2.2", `${exe}.backup`);
    await update("1.2.3");
    await update("1.2.3");
    expect(files()).toEqual(["codecast", "codecast.backup-v1.2.3-2.gz"]);
    expect(unpacked(`${exe}.backup-v1.2.3-2.gz`)).toBe(program("1.2.3"));
  });

  it("comes back from its compressed copy with the command the update names", async () => {
    hold(HELD);
    const before = readFileSync(exe);
    await update("1.2.4");
    const command = keptLines()[0].split("To go back to it: ")[1];
    execFileSync("sh", ["-c", command]);
    expect(readFileSync(exe).equals(before)).toBe(true);
    expect(String(execFileSync(exe, ["--version"])).trim()).toBe("1.2.3");
    expect(files()).toEqual(["codecast", "codecast.backup-v1.2.3.gz"]);
  });

  it("takes the older kept ones with it, packed or not, and nothing else", async () => {
    hold(HELD);
    for (const v of ["1.1.914", "1.2.1", "1.2.1-2", "1.2.2.gz"]) install(v, `${exe}.backup-v${v}`);
    // One from before updates kept anything, the one that was never published, an unfinished copy, a copy somebody named, another program's, a folder and a link.
    const others = ["codecast.backup-v1.1.739", "codecast.backup-v1.1.929.gz", "codecast.backup-v1.2.1.gz.part", "codecast.backup-v1.2.1-mine", "codecast.backup-old", "other.backup-v1.2.1"];
    for (const name of others) install("0", join(bin, name));
    mkdirSync(`${exe}.backup-v1.2.0`);
    symlinkSync(exe, `${exe}.backup-v1.1.999`);
    await update("1.2.4");
    expect(files()).toEqual(["codecast", ...others, "codecast.backup-v1.2.0", "codecast.backup-v1.1.999", "codecast.backup-v1.2.3.gz"].sort());
    expect(said).toContain("Deleted the older kept versions, which can be downloaded again: 1.1.914, 1.2.1, 1.2.1, 1.2.2");
  });

  it("keeps its mode and time in the compressed copy", () => {
    utimesSync(exe, 1000, 1000);
    const packed = compressKept(exe);
    expect([packed, statSync(packed).mode & 0o777, statSync(packed).mtimeMs]).toEqual([`${exe}.gz`, 0o755, 1_000_000]);
    expect(existsSync(exe)).toBe(false);
  });

  it("stays uncompressed, whole and alone, when the disk has no room for the copy", () => {
    expect(() => compressKept(exe, () => 2 * statSync(exe).size - 1)).toThrow("too little free disk space");
    expect([files(), readFileSync(exe, "utf8")]).toEqual([["codecast"], program("1.2.3")]);
  });

  // A gzip that fails, one that packs other bytes, and one whose copy is cut short, each found first on the PATH.
  for (const [what, script, why] of [
    ["gzip fails", "exit 1", /gzip/],
    ["the copy holds other bytes", 'case "$2" in -c) printf other | "$REAL" -c ;; *) exec "$REAL" "$@" ;; esac', /same bytes/],
    ["the copy is cut short", 'case "$2" in -c) "$REAL" -c "$3" | head -c 20 ;; *) exec "$REAL" "$@" ;; esac', /same bytes/],
  ] as const) {
    it(`stays uncompressed under its version, and the update succeeds and says why, when ${what}`, async () => {
      hold(HELD);
      const tools = join(dir, "tools");
      mkdirSync(tools);
      const real = String(execFileSync("sh", ["-c", "command -v gzip"])).trim();
      writeFileSync(join(tools, "gzip"), `#!/bin/sh\nREAL=${real}\n${script}\n`);
      chmodSync(join(tools, "gzip"), 0o755);
      const path = process.env.PATH;
      process.env.PATH = `${tools}${delimiter}${path}`;
      try {
        expect((await update("1.2.4")).success).toBe(true);
      } finally {
        process.env.PATH = path;
      }
      expect(files()).toEqual(["codecast", "codecast.backup-v1.2.3"]);
      expect(readFileSync(`${exe}.backup-v1.2.3`, "utf8")).toBe(program("1.2.3"));
      expect(keptLines()[0].split("It is not compressed: ")[1]).toMatch(why);
    });
  }

  it("stays at the backup's name, and the update says where, when it cannot be renamed", () => {
    renameSync(exe, `${exe}.backup`);
    const fs = keepReplacedWhileHeld({ ...nodeUpdaterFs, renameSync: () => { throw new Error("disk says no"); } }, { binary: exe, running: "1.2.3", log: (line) => void said.push(line), held: () => "held" });
    expect(() => fs.unlinkSync(`${exe}.backup`)).toThrow("disk says no");
    expect(existsSync(`${exe}.backup`)).toBe(true);
    expect(said).toEqual([`Kept the replaced program file at ${exe}.backup; it could not be renamed: disk says no`]);
  });

  it("still counts as the installed binary for a command that started from it, so the cast link never points at it", () => {
    for (const seen of ["/h/bin/codecast.backup-v1.2.3", "/h/bin/codecast.backup-v1.2.3-2", "/h/bin/codecast.backup-v1.2.3.gz", "/h/bin/codecast.backup-v1.2.3 (deleted)"]) expect(installedPath(seen)).toBe("/h/bin/codecast");
  });
});
