import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { processFolder, WAITER } from "../../../../scripts/ci/run-temp-folder";

let dir: string;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "preload-cleanup-")); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

// Two files, because --parallel loads the preload again for each file a worker takes.
const USES_BOTH = `
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
test("uses both", () => {
  expect(execFileSync("git", ["config", "--global", "user.name"], { env: { ...process.env }, encoding: "utf8" })).toBe("test\\n");
  appendFileSync(process.env.CODECAST_HARNESS_LEDGER!, "{}\\n");
});
`;

test.each([["one process", []], ["one worker for both files", ["--parallel=1"]], ["parallel workers", ["--parallel=2"]]])(
  "the preloaded helpers leave nothing in the temp directory: %s",
  (_how, flags) => {
    const cwd = fs.mkdtempSync(path.join(dir, "run-"));
    const tmp = path.join(cwd, "tmp");
    fs.mkdirSync(tmp);
    for (const name of ["a", "b"]) fs.writeFileSync(path.join(cwd, `${name}.test.ts`), USES_BOTH);
    const { GIT_CONFIG_GLOBAL: _git, CODECAST_HARNESS_LEDGER: _ledger, ...env } = process.env;
    const preloads = ["gitIdentity.ts", "sandboxHarnessLedger.ts"].flatMap((f) => ["--preload", path.join(import.meta.dir, f)]);
    const run = spawnSync(process.execPath, ["test", ...preloads, ...flags], { cwd, env: { ...env, TMPDIR: tmp }, encoding: "utf8", timeout: 60_000 });
    expect(run.stderr).toContain(" 2 pass");
    expect(run.status).toBe(0);
    expect(fs.readdirSync(tmp)).toEqual([]);
  },
  90_000,
);

// The run's own folder (scripts/ci/run-temp-folder.ts), for each way a run ends.
const CI = path.join(import.meta.dir, "../../../../scripts/ci");
const RUN_FOLDER = path.join(CI, "run-temp-folder-preload.ts");

// Cleans up nothing, and leaves a child running that outlives the test process.
const LEAVES_ALL = `
import { expect, test } from "bun:test";
import { spawn, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
test("leaves everything", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "left-"));
  fs.mkdirSync(path.join(dir, "deep"));
  fs.writeFileSync(path.join(dir, "deep", "file"), "x");
  fs.chmodSync(path.join(dir, "deep"), 0o500);
  execFileSync("sh", ["-c", 'echo x > "$TMPDIR/from-a-child"']);
  spawn("sleep", ["20"], { detached: true, stdio: "ignore" }).unref();
  fs.writeFileSync(path.join(process.env.READY!, path.basename(import.meta.path)), os.tmpdir());
  const end = process.env.END!;
  if (end === "fail") expect(1).toBe(2);
  if (end === "exit") process.exit(3);
  if (end === "crash") process.kill(process.pid, "SIGSEGV");
  if (end === "wait") await Bun.sleep(30_000);
  // Still running when the file is over, and makes its path again.
  if (end === "late") setImmediate(() => setImmediate(() => fs.mkdirSync(path.join(dir, "late"), { recursive: true })));
}, 40_000);
`;

function world(files: string[]) {
  const cwd = fs.mkdtempSync(path.join(dir, "run-"));
  const [tmp, ready] = ["tmp", "ready"].map((name) => path.join(cwd, name));
  for (const made of [tmp, ready]) fs.mkdirSync(made);
  for (const name of files) fs.writeFileSync(path.join(cwd, `${name}.test.ts`), LEAVES_ALL);
  return { cwd, tmp, ready };
}

async function until(what: () => boolean, ms = 20_000): Promise<void> {
  for (const end = performance.now() + ms; performance.now() < end; await Bun.sleep(20)) if (what()) return;
}

const start = (w: ReturnType<typeof world>, end: string, flags: string[] = [], env: Record<string, string> = {}) =>
  Bun.spawn([process.execPath, "test", "--preload", RUN_FOLDER, ...flags], {
    cwd: w.cwd, env: { ...process.env, TMPDIR: w.tmp, READY: w.ready, END: end, ...env }, stdin: "ignore", stdout: "ignore", stderr: "pipe", detached: true,
  });

test.each([
  ["normal end", "normal", [], 0],
  ["a write after the last test", "late", [], 0],
  ["failing test", "fail", [], 1],
  ["a failure that stops the run", "fail", ["--bail"], 1],
  ["process.exit in a test", "exit", [], 3],
  ["crash", "crash", [], null],
  ["SIGTERM", "wait", [], null],
  ["SIGKILL", "wait", [], null],
  ["the whole process group, SIGKILL", "wait", [], null],
  ["two workers, normal end", "normal", ["--parallel=2"], 0],
  ["one worker for both files", "late", ["--parallel=1"], 0],
  ["two workers, failing tests", "fail", ["--parallel=2"], 1],
  ["two workers, SIGTERM", "wait", ["--parallel=2"], null],
  ["two workers, SIGKILL", "wait", ["--parallel=2"], null],
] as Array<[string, string, string[], number | null]>)("a run's temp folder goes with it: %s", async (how, end, flags, code) => {
  const files = flags[0]?.startsWith("--parallel") ? ["a", "b"] : ["a"];
  const w = world(files);
  const neighbour = path.join(w.cwd, "tmp", "cct-neighb");
  fs.mkdirSync(neighbour);
  fs.writeFileSync(path.join(neighbour, "kept"), "");
  const run = start(w, end, flags);
  if (end === "wait") {
    await until(() => fs.readdirSync(w.ready).length === files.length);
    process.kill(how.startsWith("the whole process group") ? -run.pid : run.pid, how.endsWith("SIGKILL") ? "SIGKILL" : "SIGTERM");
  }
  const exit = await run.exited;
  if (code !== null) expect(exit).toBe(code);
  else expect(exit).not.toBe(0);
  const used = fs.readdirSync(w.ready).map((name) => fs.readFileSync(path.join(w.ready, name), "utf8"));
  expect(used).toHaveLength(files.length);
  for (const folder of used) expect(path.dirname(path.dirname(folder))).toBe(w.tmp);
  // One folder per process, and in it one per file.
  expect(new Set(used).size).toBe(files.length);
  // Two short files may share a worker; two that wait are in two.
  const processes = new Set(used.map((folder) => path.dirname(folder))).size;
  if (flags[0] !== "--parallel=2") expect(processes).toBe(1);
  else if (end === "wait") expect(processes).toBe(2);
  await until(() => fs.readdirSync(w.tmp).length === 1);
  expect(fs.readdirSync(w.tmp)).toEqual(["cct-neighb"]);
  expect(fs.readdirSync(neighbour)).toEqual(["kept"]);
}, 60_000);

test("CODECAST_KEEP_TEST_TMP keeps the folder and says where it is", async () => {
  const w = world(["a"]);
  const run = start(w, "normal", [], { CODECAST_KEEP_TEST_TMP: "1" });
  const said = await new Response(run.stderr).text();
  expect(await run.exited).toBe(0);
  const kept = / stays at (.*)/.exec(said)![1]!;
  expect(path.dirname(path.dirname(kept))).toBe(w.tmp);
  expect(fs.existsSync(path.join(kept, "from-a-child"))).toBe(true);
  spawnSync("chmod", ["-R", "u+rwx", w.tmp]);
});

/** The waiter on `target`, its output open for as long as it lives. Its run ends when `hold` closes. */
function waiter(target: string, fifo: string) {
  spawnSync("mkfifo", [fifo]);
  const hold = fs.openSync(fifo, fs.constants.O_RDWR);
  const end = fs.openSync(fifo, fs.constants.O_RDONLY);
  const shell = Bun.spawn(["/bin/sh", "-c", WAITER, "waiter", target], { stdio: [end, "pipe", "ignore"] });
  fs.closeSync(end);
  return { shell, hold, ended: new Response(shell.stdout as ReadableStream).text() };
}

test("the waiter takes only a folder made a moment ago, by its real name", async () => {
  const at = fs.mkdtempSync(path.join(dir, "waiter-"));
  const used = path.join(at, "used"), fresh = path.join(at, "fresh"), link = path.join(at, "link");
  for (const made of [used, fresh]) fs.mkdirSync(made);
  fs.writeFileSync(path.join(used, "someone's"), "");
  fs.symlinkSync(fresh, link);
  for (const [target, fifo] of [[used, path.join(used, ".run")], [link, path.join(fresh, ".run")], [path.join(at, "missing"), path.join(at, ".run")], ["", path.join(at, ".run2")]]) {
    const w = waiter(target!, fifo!);
    expect(await w.shell.exited).toBe(1);
    fs.closeSync(w.hold);
    await w.ended;
  }
  expect(fs.existsSync(path.join(used, "someone's"))).toBe(true);
  expect(fs.existsSync(fresh)).toBe(true);
});

test("the waiter ends with the run, and leaves a folder that took the run's name", async () => {
  const at = fs.mkdtempSync(path.join(dir, "waiter-"));
  const mine = path.join(at, "mine");
  fs.mkdirSync(mine);
  const w = waiter(mine, path.join(mine, ".run"));
  expect(await w.shell.exited).toBe(0);
  fs.rmSync(mine, { recursive: true });
  fs.mkdirSync(mine);
  fs.writeFileSync(path.join(mine, "another's"), "");
  fs.closeSync(w.hold);
  await w.ended;
  expect(fs.readdirSync(mine)).toEqual(["another's"]);
});

test("a folder that already has the process's name is another run's", async () => {
  const at = fs.mkdtempSync(path.join(dir, "taken-"));
  const first = path.join(at, `cct-${process.pid.toString(36)}`);
  fs.mkdirSync(first);
  // A name alone proves nothing: this FIFO is not the one behind the descriptor it names.
  spawnSync("mkfifo", [path.join(first, ".run0")]);
  const mine = processFolder(at, false);
  expect(mine.dir).toBe(`${first}-1`);
  expect(processFolder(at, false)).toEqual(mine);
  fs.closeSync(mine.held!);
  await until(() => !fs.existsSync(mine.dir));
  expect(fs.readdirSync(at)).toEqual([path.basename(first)]);
});

test("a command run through run-temp-folder.ts gets a folder too, and its exit code comes back", async () => {
  const tmp = fs.mkdtempSync(path.join(dir, "cmd-"));
  const run = spawnSync(process.execPath, [path.join(CI, "run-temp-folder.ts"), "sh", "-c", 'echo "$TMPDIR"; touch "$TMPDIR/x"; exit 7'], { env: { ...process.env, TMPDIR: tmp }, encoding: "utf8" });
  expect(path.dirname(path.dirname(run.stdout.trim()))).toBe(tmp);
  expect(run.status).toBe(7);
  expect(fs.readdirSync(tmp)).toEqual([]);
});

// The process's folder is moved away and another one takes its path, down to the subfolder TMPDIR names.
const REPLACES = 'whole=$(dirname "$TMPDIR"); mv "$whole" "$whole.moved"; mkdir -p "$TMPDIR"; echo x > "$TMPDIR/marker"; echo x > "$whole/marker"';

test("a normal end leaves a folder that took the run's path: a command", () => {
  const tmp = fs.mkdtempSync(path.join(dir, "cmd-"));
  const run = spawnSync(process.execPath, [path.join(CI, "run-temp-folder.ts"), "sh", "-c", `${REPLACES}; echo "$TMPDIR"`], { env: { ...process.env, TMPDIR: tmp }, encoding: "utf8" });
  expect(run.status).toBe(0);
  const at = run.stdout.trim();
  expect(fs.readdirSync(at)).toEqual(["marker"]);
  expect(fs.readdirSync(path.dirname(at)).sort()).toEqual([path.basename(at), "marker"].sort());
});

test("a normal end leaves a folder that took the run's path: a test run", async () => {
  const w = world([]);
  fs.writeFileSync(path.join(w.cwd, "a.test.ts"), `
    import { test } from "bun:test";
    import { execFileSync } from "node:child_process";
    import { writeFileSync } from "node:fs";
    test("replaces", () => { execFileSync("sh", ["-c", ${JSON.stringify(REPLACES)}]); writeFileSync(process.env.READY + "/at", process.env.TMPDIR!); });
  `);
  expect(await start(w, "normal").exited).toBe(0);
  const at = fs.readFileSync(path.join(w.ready, "at"), "utf8");
  // Time for the waiter to do what it must not.
  await Bun.sleep(300);
  expect(fs.readdirSync(at)).toEqual(["marker"]);
  expect(fs.readdirSync(path.dirname(at)).sort()).toEqual([path.basename(at), "marker"].sort());
});

test("cleanup opens the run's own folders and leaves a file it shares a hard link with as it was", () => {
  const tmp = fs.mkdtempSync(path.join(dir, "cmd-"));
  const outside = path.join(fs.mkdtempSync(path.join(dir, "outside-")), "file");
  fs.writeFileSync(outside, "kept", { mode: 0o400 });
  const closed = path.join(path.dirname(outside), "closed");
  fs.mkdirSync(closed, { mode: 0o500 });
  const script = 'mkdir -p "$TMPDIR/a/b"; ln "$1" "$TMPDIR/a/b/link"; ln -s "$2" "$TMPDIR/a/b/symlink"; chmod 0 "$TMPDIR/a/b"; chmod 500 "$TMPDIR/a"';
  const run = spawnSync(process.execPath, [path.join(CI, "run-temp-folder.ts"), "sh", "-c", script, "sh", outside, closed], { env: { ...process.env, TMPDIR: tmp }, encoding: "utf8" });
  expect(run.status).toBe(0);
  expect(fs.readdirSync(tmp)).toEqual([]);
  expect(fs.readFileSync(outside, "utf8")).toBe("kept");
  expect(fs.statSync(outside).mode & 0o777).toBe(0o400);
  expect(fs.statSync(closed).mode & 0o777).toBe(0o500);
});

test("children with a HOME of their own use the compile cache the run started with", () => {
  const home = fs.mkdtempSync(path.join(dir, "home-"));
  const { BUN_RUNTIME_TRANSPILER_CACHE_PATH: _run, XDG_CACHE_HOME: _xdg, ...env } = process.env;
  const cacheOf = (more: Record<string, string>) => spawnSync(process.execPath, [path.join(CI, "run-temp-folder.ts"), "sh", "-c", 'HOME=/elsewhere; echo "$BUN_RUNTIME_TRANSPILER_CACHE_PATH"'], { env: { ...env, HOME: home, ...more }, encoding: "utf8" }).stdout.trim();
  expect(cacheOf({})).toBe(path.join(home, ".bun/install/cache/@t@"));
  expect(cacheOf({ BUN_RUNTIME_TRANSPILER_CACHE_PATH: "/chosen" })).toBe("/chosen");
});

test("every package's tests start with the run's own temp folder", () => {
  const root = path.join(import.meta.dir, "../../../..");
  const packages = fs.readdirSync(path.join(root, "packages")).filter((name) => {
    try { return /\bbun test\b/.test(JSON.parse(fs.readFileSync(path.join(root, "packages", name, "package.json"), "utf8")).scripts?.test ?? ""); } catch { return false; }
  });
  for (const at of [root, ...[...packages, "mobile"].map((name) => path.join(root, "packages", name))]) {
    const config = Bun.TOML.parse(fs.readFileSync(path.join(at, "bunfig.toml"), "utf8")) as { test: { preload: string[] } };
    expect(path.resolve(at, config.test.preload[0]!)).toBe(RUN_FOLDER);
  }
});

// A git hook's GIT_DIR wins over a test's working directory, and a scratch repository's config and commits then go into
// the repository the hook runs for (2027-01-02: a test's commit landed on main in place of the change).
test("a run started with a hook's GIT_DIR cannot reach that repository", () => {
  const cwd = fs.mkdtempSync(path.join(dir, "run-"));
  const real = path.join(cwd, "real");
  const own = path.join(cwd, "own");
  for (const made of [real, own]) fs.mkdirSync(made);
  spawnSync("git", ["init", "-q"], { cwd: real });
  fs.writeFileSync(path.join(cwd, "a.test.ts"), `
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
test("makes a repository", () => {
  for (const args of [["init", "-q"], ["config", "user.name", "intruder"]]) execFileSync("git", args, { cwd: ${JSON.stringify(own)} });
  expect(Bun.spawnSync(["git", "config", "user.email", "intruder@example.com"], { cwd: ${JSON.stringify(own)}, env: process.env }).exitCode).toBe(0);
});
`);
  const run = spawnSync(process.execPath, ["test", "--preload", RUN_FOLDER], { cwd, env: { ...process.env, GIT_DIR: path.join(real, ".git") }, encoding: "utf8", timeout: 60_000 });
  expect([run.status, run.stderr.includes(" 1 pass")]).toEqual([0, true]);
  expect(fs.readFileSync(path.join(real, ".git", "config"), "utf8")).not.toContain("intruder");
  expect(fs.readFileSync(path.join(own, ".git", "config"), "utf8")).toContain("intruder@example.com");
}, 90_000);
