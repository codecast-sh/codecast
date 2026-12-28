/**
 * Faster starts: a compiled cast makes no lookup from the folder it was built in (build-with-native.ts
 * WS_NATIVE_DEFINES). Convex bundles ws with its optional native helpers, whose lookup has the build folder baked in:
 * each start listed every folder from the root down to it, which takes minutes when one of them is a full temp folder.
 *
 * A real binary is built from main.ts through build-with-native.ts into this test's own folder. The baked source path
 * is the checkout's, which a test cannot own, so one check is on the part of that lookup the test does own, the
 * `prebuilds/` folder beside the binary: a file there is never read (its access time stays). Where strace exists, a
 * start must also open and list nothing in the source tree, the folder above it, or any such lookup folder.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const CLI = path.resolve(import.meta.dir, "..");
const SOURCE_TREE = path.resolve(CLI, "../..");

let stage = "";
let binary = "";
let helper = "";

beforeAll(() => {
  stage = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-ws-lookup-")));
  binary = path.join(stage, "bin", "cast");
  // An empty stand-in for the Mac computer helper: a universal swift build needs full Xcode, and nothing here reads it.
  const helperTar = path.join(stage, "helper.tar");
  fs.writeFileSync(helperTar, "");
  const built = spawnSync(process.execPath, ["scripts/build-with-native.ts", "src/main.ts", "--compile", `--outfile=${binary}`], { cwd: CLI, encoding: "utf8", timeout: 300_000, env: { ...process.env, CODECAST_COMPUTER_HELPER_TAR: helperTar } });
  if (built.status !== 0) throw new Error(`build failed: ${built.stderr.slice(-2000)}`);
  helper = path.join(stage, "bin", "prebuilds", `${process.platform}-${process.arch}`, "node.napi.node");
  fs.mkdirSync(path.dirname(helper), { recursive: true });
  fs.writeFileSync(helper, "an invented file\n");
}, 320_000);

afterAll(() => {
  if (stage) fs.rmSync(stage, { recursive: true, force: true });
});

/** Run the binary from the test's folder with a home of its own and nothing signed in; `wrap` puts a tracer in front. */
function start(args: string[], wrap: string[] = []) {
  const home = fs.mkdtempSync(path.join(stage, "home-"));
  const argv = [...wrap, binary, ...args];
  return spawnSync(argv[0]!, argv.slice(1), { cwd: stage, encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH, HOME: home, CODECAST_DIR: path.join(home, ".codecast"), CODECAST_NO_AUTOSTART: "1" } });
}

/** Whether reading a file moves its access time on this filesystem (relatime moves it when it is older than mtime). */
function accessTimeMoves(): boolean {
  const probe = path.join(stage, "atime-probe");
  fs.writeFileSync(probe, "x");
  fs.utimesSync(probe, new Date(1_000_000), fs.statSync(probe).mtime);
  fs.readFileSync(probe);
  return fs.statSync(probe).atimeMs > 1_000_000;
}

test("a start reads nothing from the lookup folder beside the binary", () => {
  if (!accessTimeMoves()) return console.warn("access times do not move on this filesystem; the strace test below is the check here");
  fs.utimesSync(helper, new Date(1_000_000), fs.statSync(helper).mtime);
  const r = start(["--version"]);
  expect(r.status).toBe(0);
  expect(fs.statSync(helper).atimeMs).toBe(1_000_000);
}, 60_000);

const strace = spawnSync("sh", ["-c", "command -v strace"], { encoding: "utf8" }).stdout.trim();

test.skipIf(!strace)("a start opens and lists nothing in the build folder or the folder above it", () => {
  const trace = path.join(stage, "trace.txt");
  const r = start(["--version"], [strace, "-f", "-qq", "-e", "trace=open,openat,getdents64,stat,statx,newfstatat,lstat,access", "-o", trace]);
  expect(r.status).toBe(0);
  const touched = [...fs.readFileSync(trace, "utf8").matchAll(/"([^"]+)"/g)].map((m) => m[1]!.replace(/\/$/, ""));
  const above = path.dirname(SOURCE_TREE);
  expect(touched.filter((p) => p === SOURCE_TREE || p.startsWith(`${SOURCE_TREE}/`) || p === above || /\/prebuilds(\/|$)|\/build\/(Release|Debug)(\/|$)/.test(p))).toEqual([]);
}, 60_000);
