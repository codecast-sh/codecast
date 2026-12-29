/**
 * A tree's pinned bun (`[bun]` in .codecast/check.toml): what the table means, and that only the package its checksum
 * names is ever run, however many asks want it at once (checkBunPin.ts). The package is a script in a tarball here.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { bunRunSpare, bunPeakKey, isBunRun, listWatchers, readBunPin, readCheckConfig, readChecker, repoOf, watchDir, watcherIdentity, writeWatchState } from "./check.js";
import { checkWithBun } from "./checkBun.js";
import { bunPackageUrl, bunPlatform, pinnedBun, pinnedBunPath } from "./checkBunPin.js";
import { runCheckCommand } from "./checkCommand.js";
import { CheckFailure, summarize } from "./checkOutcome.js";
import { machineMemoryProbe, memoryMarginBytes, recordPeak } from "./watcherMemory.js";

const SUM = "a".repeat(64);
let isolation: IsolatedCodecastDir;
let tree: string;
const realIdentity = watcherIdentity.matches;
const realProbe = { ...machineMemoryProbe };
beforeEach(() => {
  isolation = isolateCodecastDir("cast-check-bun-pin-");
  tree = fs.mkdtempSync(path.join(os.tmpdir(), "cast-bun-pin-tree-"));
  watcherIdentity.matches = (command, pid) => pid === process.pid || realIdentity(command, pid);
});
afterEach(() => {
  isolation.restore();
  fs.rmSync(tree, { recursive: true, force: true });
  watcherIdentity.matches = realIdentity;
  Object.assign(machineMemoryProbe, realProbe);
});

const config = (text: string) => {
  fs.mkdirSync(path.join(tree, ".codecast"), { recursive: true });
  fs.writeFileSync(path.join(tree, ".codecast/check.toml"), text);
};
const PROJECTS = '[projects]\nweb = "tsconfig.json"\n';

describe("the [bun] table", () => {
  test("it makes bun the checker, and checker = \"tsc\" above it goes back to the watchers", () => {
    config(`[bun]\nversion = "1.5.0"\n[bun.sha256]\nlinux-aarch64 = "${SUM}"\n${PROJECTS}`);
    expect(readBunPin(tree)).toEqual({ version: "1.5.0", sha256: { "linux-aarch64": SUM } });
    expect(readChecker(tree)).toBe("bun");
    expect(readCheckConfig(tree)).toEqual([{ name: "web", tsconfig: "tsconfig.json" }]);
    config(`checker = "tsc"\n[bun]\nversion = "1.5.0"\n[bun.sha256]\nlinux-aarch64 = "${SUM}"\n${PROJECTS}`);
    expect(readChecker(tree)).toBe("tsc");
    config(PROJECTS);
    expect(readBunPin(tree)).toBeNull();
  });

  test("a table with no version, or a sum that is none, is named", () => {
    config(`[bun]\nversion = "latest"\n${PROJECTS}`);
    expect(() => readCheckConfig(tree)).toThrow(/bun\.version must be a version/);
    config(`[bun]\nversion = "1.5.0"\n[bun.sha256]\nlinux-aarch64 = "abc"\n${PROJECTS}`);
    expect(() => readCheckConfig(tree)).toThrow(/\[bun\.sha256\]/);
  });

  test("this repository pins one for every platform cast ships on", () => {
    const pin = readBunPin(path.resolve(import.meta.dir, "../../.."))!;
    expect(Object.keys(pin.sha256).sort()).toEqual([["darwin", "arm64"], ["darwin", "x64"], ["linux", "arm64"], ["linux", "x64"]].map(([os, arch]) => bunPlatform(os, arch)));
  });
});

/** An npm package holding `script` as its bun, and its sha256. */
function pack(script: string): { tgz: string; sha256: string } {
  const dir = path.join(tree, "pack");
  fs.mkdirSync(path.join(dir, "package/bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package/bin/bun"), `#!/bin/bash\n${script}\n`);
  fs.writeFileSync(path.join(dir, "package/README.md"), "not needed\n");
  const tgz = path.join(tree, "bun.tgz");
  expect(spawnSync("tar", ["-czf", tgz, "-C", dir, "package"]).status).toBe(0);
  return { tgz, sha256: createHash("sha256").update(fs.readFileSync(tgz)).digest("hex") };
}

describe("fetching it", () => {
  test("asks at once share one fetch, and later ones need none", async () => {
    const { tgz, sha256 } = pack("echo 1.5.0");
    const urls: string[] = [];
    const download = async (url: string, dest: string) => { urls.push(url); await Bun.sleep(20); fs.copyFileSync(tgz, dest); };
    const pin = { version: "1.5.0", sha256: { "linux-aarch64": sha256 } };
    const ask = () => pinnedBun(pin, { platform: "linux-aarch64", download });
    const [a, b] = await Promise.all([ask(), ask()]);
    expect(a).toBe(b);
    expect(await ask()).toBe(pinnedBunPath("1.5.0", sha256));
    expect(urls).toEqual([bunPackageUrl("1.5.0", "linux-aarch64")]);
    expect(String(spawnSync(a, ["--version"]).stdout).trim()).toBe("1.5.0");
    // Only the binary stays.
    expect(fs.readdirSync(path.dirname(a))).toEqual(["bun"]);
  });

  test("a package that is not the pinned one, or that cannot be fetched, runs nothing and gives no verdict", async () => {
    const { tgz } = pack("echo 1.5.0");
    const pin = { version: "1.5.0", sha256: { "linux-aarch64": SUM } };
    const refused = async (download: (url: string, dest: string) => Promise<void>) => {
      const err = await pinnedBun(pin, { platform: "linux-aarch64", download }).catch((e) => e);
      expect(err).toBeInstanceOf(CheckFailure);
      expect(fs.readdirSync(path.dirname(pinnedBunPath("1.5.0", SUM)))).toEqual([]);
      return summarize([{ project: "web", failure: err }]);
    };
    expect(await refused(async (_url, dest) => fs.copyFileSync(tgz, dest))).toMatchObject({ exit: 70, hint: expect.stringContaining("[bun] table") });
    expect(await refused(async () => { throw new Error("curl: (6) Could not resolve host"); })).toMatchObject({ exit: 70, hint: expect.stringContaining("registry.npmjs.org") });
    const none = await pinnedBun(pin, { platform: "plan9-mips" }).catch((e) => e);
    expect(none.message).toContain("pins none for plan9-mips");
  });

  test("a folder that cannot be made is no-bun too, and the next ask tries again once it can", async () => {
    const { tgz, sha256 } = pack("echo 1.5.0");
    const pin = { version: "1.5.0", sha256: { "linux-aarch64": sha256 } };
    const download = async (_url: string, dest: string) => fs.copyFileSync(tgz, dest);
    const inTheWay = path.dirname(path.dirname(pinnedBunPath("1.5.0", sha256)));
    fs.writeFileSync(inTheWay, "");
    const err = await pinnedBun(pin, { platform: "linux-aarch64", download }).catch((e) => e);
    expect(err.kind).toBe("no-bun");
    fs.rmSync(inTheWay);
    expect(await pinnedBun(pin, { platform: "linux-aarch64", download })).toBe(pinnedBunPath("1.5.0", sha256));
  });
});

test("an ask runs the pinned bun on one thread, whatever bun is on PATH", async () => {
  // A machine whose own bun is 1.3.5, and the pinned one already here.
  const pinned = pinnedBunPath("1.5.0", SUM);
  for (const [file, version] of [[path.join(tree, "bin/bun"), "1.3.5"], [pinned, "1.5.0"]] as const) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/bash\necho ${version}\n`, { mode: 0o755 });
  }
  config(`[bun]\nversion = "1.5.0"\n[bun.sha256]\n${bunPlatform()} = "${SUM}"\n${PROJECTS}`);
  const PATH = process.env.PATH;
  process.env.PATH = `${path.join(tree, "bin")}:${PATH}`;
  const bins: string[] = [];
  const dir = watchDir(tree, "web");
  try {
    const start = (_r: string, _t: unknown, bin: string, id: string) => {
      bins.push(bin);
      fs.mkdirSync(path.join(dir, "bun-results"), { recursive: true });
      fs.writeFileSync(path.join(dir, "bun-results", `${id}.json`), JSON.stringify({ runId: id, startedAt: 1, finishedAt: 2, errors: 0, diagnostics: "" }));
    };
    expect(await checkWithBun({ name: "web", tsconfig: "tsconfig.json" }, tree, { start, signature: () => null })).toMatchObject({ errors: 0, checker: "bun" });
    expect(bins).toEqual([pinned]);
    // A pinned bun that does not run here is no verdict, not a turn for the machine's own.
    fs.writeFileSync(pinned, "#!/bin/bash\nexit 127\n");
    const err = await checkWithBun({ name: "web", tsconfig: "tsconfig.json" }, tree, { start, signature: () => null }).catch((e) => e);
    expect(err.kind).toBe("no-bun");
    expect(bins).toHaveLength(1);
  } finally {
    process.env.PATH = PATH;
  }
});

describe("programs beside each other", () => {
  const GB = 2 ** 30;
  const TOTAL = 32 * GB;
  const machine = (free: number) => {
    Object.assign(machineMemoryProbe, { platform: "linux", totalBytes: () => TOTAL, read: () => ({ availableBytes: memoryMarginBytes(TOTAL) + free, swapUsedBytes: 0, swapTotalBytes: 0 }) });
    for (const p of ["web", "cli"]) for (const at of [1, 2, 3]) recordPeak(repoOf(tree), bunPeakKey(p), { at, bytes: 4 * GB, outcome: "clean", root: tree });
  };
  // One that has only just started: next to nothing in memory, and 5 GB (its size x 1.25) still to take.
  const running = (project: string) => writeWatchState(watchDir(tree, project), { pid: process.pid, project, tsconfig: "x", root: tree, startedAt: Date.now(), inProgress: true, checker: "bun", runId: project });
  const cap = process.env.CAST_CHECK_BUN_RUNS;
  beforeEach(() => { process.env.CAST_CHECK_BUN_RUNS = "2"; });
  afterEach(() => { if (cap === undefined) delete process.env.CAST_CHECK_BUN_RUNS; else process.env.CAST_CHECK_BUN_RUNS = cap; });

  test("a second starts only when its memory fits beside what the first has yet to take, and a slot is free", () => {
    machine(6 * GB);
    expect(bunRunSpare(tree, "web", 1)).toBe(true);
    running("cli");
    expect(listWatchers().filter(isBunRun)).toHaveLength(1);
    expect(bunRunSpare(tree, "web", 1)).toBe(false);
    machine(11 * GB);
    expect(bunRunSpare(tree, "web", 1)).toBe(true);
    running("convex");
    expect(bunRunSpare(tree, "web", 1)).toBe(false);
  });
});

test("a machine that cannot fetch the pinned bun sends the program to a host, and takes its verdict", async () => {
  config(`[bun]\nversion = "1.5.0"\n[bun.sha256]\nplan9-mips = "${SUM}"\n${PROJECTS}`);
  spawnSync("git", ["init", "-q", tree]);
  const asked: string[][] = [];
  const cwd = process.cwd();
  const exit = spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
  const quiet = [spyOn(console, "log").mockImplementation(() => {}), spyOn(console, "error").mockImplementation(() => {})];
  try {
    process.chdir(tree);
    const ran = runCheckCommand(["web"], { elsewhere: true }, {
      hosts: () => ({
        hosts: async () => [{ id: "roomy", info: { host: "h", cpus: 4, memAvailGb: 12, memTotalGb: 16, diskFreeGb: 80, load1: 0.5, active: 0, queued: 0, slots: 2 } }],
        refusal: () => null, adopt: async () => ({}), note: () => {}, retire: async () => {},
        run: async (_host: string, projects: string[]) => { asked.push(projects); return { code: 0 }; },
      }) as never,
    });
    expect(await ran.catch((e) => e.message)).toBe("exit 0");
    expect(asked).toEqual([["web"]]);
  } finally {
    process.chdir(cwd);
    exit.mockRestore();
    for (const s of quiet) s.mockRestore();
  }
});
