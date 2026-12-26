import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { loadScaledMs } from "./test-helpers/machineLoad.js";
import { lsofOf, psLines, realCleanupDeps } from "./temporaryCleanup.js";
import { createFileHeld } from "./temporaryLiveness.js";

// The real `psLines` and `lsofOf`, run against stand-in `ps` and `lsof` scripts in a temp dir that is the whole PATH. The cleanup's tests replace both
// functions, so a `ps` that is missing or fails turning into "" (nothing running) would pass them all.
const isolated = isolateCodecastDir("temporary-probes-");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-probes-"));
const savedPath = process.env.PATH;
const savedHome = process.env.HOME;
let n = 0;
beforeAll(() => { process.env.HOME = path.join(scratch, "home"); });
afterEach(() => { process.env.PATH = savedPath; });
afterAll(() => {
  process.env.PATH = savedPath;
  process.env.HOME = savedHome;
  isolated.restore();
  fs.rmSync(scratch, { recursive: true, force: true });
});
const LIMIT = loadScaledMs(15_000);

/** A directory that is the whole PATH, with a stand-in for each named tool: a shell script with this body. */
function bin(tools: Record<string, string>): string {
  const dir = path.join(scratch, `bin${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(tools)) {
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`);
    fs.chmodSync(path.join(dir, name), 0o755);
  }
  process.env.PATH = dir;
  return dir;
}

describe("the real ps probe", () => {
  test("a ps that is not installed is null, never an empty list", async () => {
    bin({});
    expect(await psLines()).toBeNull();
  }, LIMIT);

  test("a ps that exits non-zero is null, whatever it printed", async () => {
    bin({ ps: 'echo "codex resume something"\nexit 1' });
    expect(await psLines()).toBeNull();
  }, LIMIT);

  test("a ps that is killed by its timeout or its output limit is null", async () => {
    bin({ ps: "kill -9 $$" });
    expect(await psLines()).toBeNull();
  }, LIMIT);

  test("a ps that works gives its lines", async () => {
    bin({ ps: 'echo "/usr/bin/vim notes.md"\necho "codex resume 11111111-2222-4333-8444-555555555555"' });
    expect(await psLines()).toContain("codex resume 11111111-2222-4333-8444-555555555555");
  }, LIMIT);

  test("the running checks built on it fail closed when ps is missing, and say free when ps answers with no match", async () => {
    const id = "11111111-2222-4333-8444-555555555555";
    bin({});
    const failing = await realCleanupDeps();
    expect(await failing.files.isRunning(id)).toBe(true);
    expect(await failing.files.opencodeRunning()).toBe(true);
    bin({ ps: 'echo "/usr/bin/vim notes.md"' });
    const working = await realCleanupDeps();
    expect(await working.files.isRunning(id)).toBe(false);
    expect(await working.files.opencodeRunning()).toBe(false);
  }, LIMIT);
});

describe("the real lsof probe", () => {
  const FILE = "/some/file.jsonl";

  test("an lsof that is not installed did not run to an exit, and the file counts as held", async () => {
    bin({});
    expect(await lsofOf(FILE)).toMatchObject({ code: null });
    expect(await createFileHeld(lsofOf)(FILE)).toBe(true);
  }, LIMIT);

  test("exit 1 with nothing printed is the one answer that frees the file", async () => {
    bin({ lsof: "exit 1" });
    expect(await lsofOf(FILE)).toEqual({ code: 1, stdout: "", stderr: "" });
    expect(await createFileHeld(lsofOf)(FILE)).toBe(false);
  }, LIMIT);

  test("a pid on stdout holds it, and so does any other exit", async () => {
    bin({ lsof: 'echo 4242' });
    expect(await lsofOf(FILE)).toMatchObject({ code: 0, stdout: "4242\n" });
    expect(await createFileHeld(lsofOf)(FILE)).toBe(true);
    bin({ lsof: 'echo "lsof: WARNING" >&2\nexit 2' });
    expect(await lsofOf(FILE)).toMatchObject({ code: 2, stderr: expect.stringContaining("WARNING") });
    expect(await createFileHeld(lsofOf)(FILE)).toBe(true);
    bin({ lsof: "kill -9 $$" });
    expect(await createFileHeld(lsofOf)(FILE)).toBe(true);
  }, LIMIT);

  test("it is asked about the file with `--` before it, so a file named like an option is not one", async () => {
    const seen = path.join(scratch, "lsof-args");
    bin({ lsof: `printf '%s\\n' "$@" > "${seen}"\nexit 1` });
    await lsofOf("-p");
    expect(fs.readFileSync(seen, "utf8").split("\n").filter(Boolean)).toEqual(["-w", "-t", "--", "-p"]);
  }, LIMIT);
});
