// What an update does with the program file it replaces, on a host held for its records and on any other. Runs the real
// updater on a made-up program in a throwaway folder: no network, no real install.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeUpdaterFs, sha256Hex } from "@platform/cli-kit/update";
import { createCodecastUpdater, installedPath, RELEASE_BASE_URL } from "./update.js";
import { keepReplacedWhileHeld } from "./updateKeep.js";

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

  it("is kept under its version on a held host, every one of them, and the update says so", async () => {
    hold(HELD);
    expect(await update("1.2.4")).toEqual({ success: true, version: "1.2.4" });
    expect(await update("1.2.5", "1.2.4")).toEqual({ success: true, version: "1.2.5" });
    expect(files()).toEqual(["codecast", "codecast.backup-v1.2.3", "codecast.backup-v1.2.4"]);
    expect(readFileSync(exe, "utf8")).toBe(program("1.2.5"));
    expect(readFileSync(`${exe}.backup-v1.2.3`, "utf8")).toBe(program("1.2.3"));
    expect(keptLines()).toEqual(["1.2.3", "1.2.4"].map((v) => `Kept the replaced program file as ${exe}.backup-v${v}: on this host's never-touch list: kept for its records`));
  });

  it("is kept when the hold cannot be read", async () => {
    hold("{ not json");
    expect((await update("1.2.4")).success).toBe(true);
    expect(files()).toEqual(["codecast", "codecast.backup-v1.2.3"]);
    expect(keptLines()[0]).toContain("cannot be read");
  });

  it("carries the version the file is, not the older one of the process that updates it", async () => {
    hold(HELD);
    await update("1.2.4", "1.0.0");
    expect(files()).toEqual(["codecast", "codecast.backup-v1.2.3"]);
  });

  it("carries the updating process's version when the file does not say its own", async () => {
    hold(HELD);
    writeFileSync(exe, "#!/bin/sh\nexit 1\n");
    await update("1.2.4");
    expect(files()).toEqual(["codecast", "codecast.backup-v1.2.3"]);
  });

  it("never replaces one kept before, and keeps a backup a stopped update left", async () => {
    hold(HELD);
    install("1.2.2", `${exe}.backup`);
    await update("1.2.3");
    await update("1.2.3");
    expect(files()).toEqual(["codecast", "codecast.backup-v1.2.2", "codecast.backup-v1.2.3", "codecast.backup-v1.2.3-2"]);
    expect(readFileSync(`${exe}.backup-v1.2.2`, "utf8")).toBe(program("1.2.2"));
  });

  it("stays at the backup's name, and the update says where, when it cannot be renamed", () => {
    renameSync(exe, `${exe}.backup`);
    const fs = keepReplacedWhileHeld({ ...nodeUpdaterFs, renameSync: () => { throw new Error("disk says no"); } }, { binary: exe, running: "1.2.3", log: (line) => void said.push(line), held: () => "held" });
    expect(() => fs.unlinkSync(`${exe}.backup`)).toThrow("disk says no");
    expect(existsSync(`${exe}.backup`)).toBe(true);
    expect(said).toEqual([`Kept the replaced program file at ${exe}.backup; it could not be renamed: disk says no`]);
  });

  it("still counts as the installed binary for a command that started from it, so the cast link never points at it", () => {
    for (const seen of ["/h/bin/codecast.backup-v1.2.3", "/h/bin/codecast.backup-v1.2.3-2", "/h/bin/codecast.backup-v1.2.3 (deleted)"]) expect(installedPath(seen)).toBe("/h/bin/codecast");
  });
});
