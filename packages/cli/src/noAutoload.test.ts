import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { COMPILED_ENV_ARGS, compileIsolationArgs } from "../scripts/build-with-native.js";
import { autoloadLeaks, plantCheckout } from "../scripts/verify-no-autoload.js";
import { bunWrapperScript, entryArgv } from "./bunIsolation.js";
import { selfExecArgv } from "./selfExec.js";

const CLI = path.resolve(import.meta.dir, "..");
const REPO = path.resolve(CLI, "../..");
const MAIN = path.join(CLI, "src/main.ts");
const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
let work: string;

beforeAll(() => { work = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "cast-no-autoload-")); });
afterAll(() => { fs.rmSync(work, { recursive: true, force: true }); });

function compile(out: string, argv: string[], env: Record<string, string> = {}) {
  const built = spawnSync(process.execPath, argv, { cwd: CLI, encoding: "utf8", timeout: 300_000, env: { ...process.env, ...env } });
  expect(built.status, built.stderr).toBe(0);
  return out;
}

describe("compiled cast", () => {
  test("the release build path ignores a checkout's bunfig.toml and .env", () => {
    const out = path.join(work, "cast");
    // An empty stand-in for the Mac computer helper: a universal swift build needs full Xcode, and nothing here reads it.
    const helper = path.join(work, "helper.tar");
    fs.writeFileSync(helper, "");
    compile(out, ["scripts/build-with-native.ts", "src/main.ts", "--compile", `--outfile=${out}`], { CODECAST_COMPUTER_HELPER_TAR: helper });
    expect(autoloadLeaks([out])).toEqual([]);
  }, 300_000);

  test("a compile without the flags runs both, so the probe can fail", () => {
    const out = path.join(work, "cast-unprotected");
    compile(out, ["build", "src/main.ts", "--compile", `--outfile=${out}`]);
    expect(autoloadLeaks([out])).toEqual(["ran the planted bunfig.toml preload", "loaded the planted .env"]);
  }, 300_000);

  test("every compile gets the flags and none may turn the autoload back on", () => {
    expect(compileIsolationArgs(["src/main.ts", "--compile"])).toEqual(COMPILED_ENV_ARGS);
    expect(compileIsolationArgs(["src/main.ts", "--compile", "--no-compile-autoload-dotenv"])).toEqual(["--no-compile-autoload-bunfig"]);
    expect(compileIsolationArgs(["src/main.ts", "--target=node"])).toEqual([]);
    expect(() => compileIsolationArgs(["--compile", "--compile-autoload-bunfig"])).toThrow(/ct-95521/);
    expect(() => compileIsolationArgs(["--compile", "--compile-autoload-dotenv=true"])).toThrow(/ct-95521/);
  });

  test("no release script or workflow compiles around build-with-native.ts", () => {
    const files = [
      ...fs.readdirSync(path.join(REPO, ".github/workflows")).map((f) => path.join(REPO, ".github/workflows", f)),
      ...fs.readdirSync(path.join(CLI, "scripts")).filter((f) => !f.endsWith(".ts")).map((f) => path.join(CLI, "scripts", f)),
      ...fs.readdirSync(path.join(REPO, "packages")).map((p) => path.join(REPO, "packages", p, "package.json")).filter((f) => fs.existsSync(f)),
    ];
    const offenders = files.filter((file) => fs.statSync(file).isFile()).flatMap((file) =>
      fs.readFileSync(file, "utf8").replace(/\\\n/g, " ").split("\n")
        .filter((line) => !/^\s*(#|\/\/)/.test(line) && /\bbun build\b/.test(line) && /--compile\b/.test(line))
        .map((line) => `${path.relative(REPO, file)}: ${line.trim()}`));
    expect(offenders).toEqual([]);
  });
});

describe("cast run from source", () => {
  test("plain `bun main.ts` runs both, so the probe can fail", () => {
    expect(autoloadLeaks([process.execPath, MAIN])).toEqual(["ran the planted bunfig.toml preload", "loaded the planted .env"]);
  }, 120_000);

  test("the installed wrapper ignores a checkout's bunfig.toml and .env", () => {
    const wrapper = path.join(work, "cast-wrapper");
    fs.writeFileSync(wrapper, bunWrapperScript(quote(process.execPath), MAIN), { mode: 0o755 });
    expect(autoloadLeaks([wrapper])).toEqual([]);
  }, 120_000);

  test("codecast-local ignores a checkout's bunfig.toml and .env", () => {
    expect(autoloadLeaks([path.join(CLI, "scripts/codecast-local")])).toEqual([]);
  }, 120_000);

  test("the wrapper and a self-spawn keep the caller's directory as cwd", () => {
    const plant = plantCheckout(fs.mkdtempSync(path.join(work, "plant-")));
    const nested = path.join(plant.root, "deeper dir");
    fs.mkdirSync(nested);
    const probeDir = fs.mkdtempSync(path.join(work, "probe-"));
    const probe = path.join(probeDir, "probe.ts");
    fs.writeFileSync(probe, `import ${JSON.stringify(path.join(CLI, "src/bunIsolation.ts"))};\nconsole.log(JSON.stringify({ cwd: process.cwd(), env: process.env.DRY_RUN_GUARD ?? null, caller: process.env.CODECAST_CALLER_CWD ?? null }));\n`);
    const wrapper = path.join(probeDir, "wrapper");
    fs.writeFileSync(wrapper, bunWrapperScript(quote(process.execPath), probe), { mode: 0o755 });
    const [command, ...args] = entryArgv(process.execPath, probe);
    for (const cwd of [plant.root, nested]) {
      for (const [cmd, argv] of [[wrapper, []], [command!, args]] as const) {
        const ran = spawnSync(cmd, argv, { cwd, encoding: "utf8" });
        expect(ran.status, ran.stderr).toBe(0);
        expect(JSON.parse(ran.stdout)).toEqual({ cwd, env: null, caller: null });
      }
    }
    expect(fs.existsSync(plant.markers.bunfig)).toBe(false);
  }, 60_000);

  test("only a bun runtime is wrapped", () => {
    expect(entryArgv("/usr/local/bin/node", "/x/main.js")).toEqual(["/usr/local/bin/node", "/x/main.js"]);
    expect(entryArgv("/usr/local/bin/cast", "/$bunfs/root/cast")).toEqual(["/usr/local/bin/cast", "/$bunfs/root/cast"]);
    expect(entryArgv("C:\\bun\\bun.exe", "C:\\x\\main.ts", "win32")).toEqual(["C:\\bun\\bun.exe", "--no-env-file", "C:\\x\\main.ts"]);
    expect(entryArgv("/u/.bun/bin/bun", "/x/main.ts", "win32")).toEqual(["/u/.bun/bin/bun", "--no-env-file", "/x/main.ts"]);
    for (const bun of ["/u/.bun/bin/bun", "/u/bin/bun-debug"]) expect(entryArgv(bun, "/x/main.ts", "linux").slice(0, 2)).toEqual(["/bin/sh", "-c"]);
  });

  test("selfExecArgv re-runs a source cast through the isolated path", () => {
    const argv = selfExecArgv("cap", "publish", "--instructions", "x.md#H");
    expect(argv.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(argv.slice(3)).toEqual([process.execPath, path.join(CLI, "src/main.ts"), "cap", "publish", "--instructions", "x.md#H"]);
  });

  test("no runtime code spawns a selfExecInfo result directly", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (!/^(test-helpers|fixtures|testing|node_modules)$/.test(entry.name)) walk(full); continue; }
        if (!entry.name.endsWith(".ts") || /\.test\.ts$/.test(entry.name)) continue;
        fs.readFileSync(full, "utf8").split("\n").forEach((line, i) => {
          if (/\b(spawn|spawnSync|execFile|execFileSync|_execFileAsync|execFileAsync)\((self\.)?executablePath\b/.test(line)) offenders.push(`${path.relative(CLI, full)}:${i + 1}`);
        });
      }
    };
    walk(path.join(CLI, "src"));
    expect(offenders).toEqual([]);
  }, 120_000);
});
