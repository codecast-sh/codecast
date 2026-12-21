// One place in the machine's materialize slot spans a worktree's checkout and its setup install (materializeSlot.ts),
// driven through acquireWorkspace on a scratch repo, as lifecycle.test.ts drives the rest of the lifecycle.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireWorkspace } from "./lifecycle.js";
import { machineMemoryProbe } from "../watcherMemory.js";

let repoRoot: string;
let codecastDir: string | undefined;
const realMemory = machineMemoryProbe.read;

beforeEach(() => {
  repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-materialize-"));
  codecastDir = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = path.join(repoRoot, "host-state");
  // A machine short of memory gives a slot one place and waits say so instead (machineSlot.ts), so these tests read a
  // calm machine wherever they run: on a loaded host the wait named memory, not the cap (Dec 14).
  machineMemoryProbe.read = () => null;
  execSync("git init -q -b main", { cwd: repoRoot });
  execSync("git config user.email t@t.t && git config user.name t", { cwd: repoRoot });
  fs.writeFileSync(path.join(repoRoot, "README.md"), "test\n");
  execSync("git add . && git commit -q -m init", { cwd: repoRoot });
});

afterEach(() => {
  machineMemoryProbe.read = realMemory;
  try {
    execSync("git worktree prune", { cwd: repoRoot, stdio: "ignore" });
  } catch {
    /* ignore */
  }
  fs.rmSync(repoRoot, { recursive: true, force: true });
  if (codecastDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = codecastDir;
});

describe("materialize slot", () => {
  test("one place spans a checkout and its install: the next tree waits for both, says so once, then starts", async () => {
    process.env.CAST_MATERIALIZE_MAX = "1";
    const said: string[] = [];
    const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      said.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const log = path.join(repoRoot, "setup.log");
      fs.mkdirSync(path.join(repoRoot, ".codecast"), { recursive: true });
      // Each install notes which trees exist as it starts, then takes a moment.
      const install = `echo start $(basename $PWD) $(command ls -1 .. | command grep -v _trash | LC_ALL=C sort | tr '\\n' ,) >> ${log}; sleep 0.4; echo end $(basename $PWD) >> ${log}`;
      fs.writeFileSync(path.join(repoRoot, ".codecast/workspace.toml"), `[setup]\ninstall = [${JSON.stringify(install)}]\n`);
      const opts = { skipHooks: true, skipPool: true, noPortProbe: true };
      await Promise.all([acquireWorkspace(repoRoot, "one", opts), acquireWorkspace(repoRoot, "two", opts)]);
      const lines = fs.readFileSync(log, "utf-8").trim().split("\n");
      const [first, second] = [lines[0]!.split(" ")[1], lines[2]!.split(" ")[1]];
      expect(lines).toEqual([`start ${first} ${first},`, `end ${first}`, `start ${second} ${[first, second].sort().join(",")},`, `end ${second}`]);
      const waits = said.filter((s) => s.startsWith("waiting to make"));
      expect(waits).toEqual([`waiting to make worktree ${second}: all 1 materialize slots on this machine are taken; it starts in turn when one frees (cast slot ls lists them)\n`]);
    } finally {
      spy.mockRestore();
      delete process.env.CAST_MATERIALIZE_MAX;
    }
  }, 30_000);
});
