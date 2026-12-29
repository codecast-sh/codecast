// The GitHub Mac can compile Swift during bun install. Keep this module independent of installed packages.
// The release step still constructs, signs and verifies the app from the same machine's binary.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findEntry, keepEntry, machineCacheDir } from "./machine-build-cache.js";

const HELPER_BINARY = "codecast-computer";

/** Where a Mac keeps the helper binaries it compiled (helperBuildKey, machine-build-cache.ts): CODECAST_HELPER_CACHE, else its own cache directory. */
export function helperCacheDir(env: NodeJS.ProcessEnv): string | null {
  return machineCacheDir("codecast-computer-helper", env.CODECAST_HELPER_CACHE);
}

export function compileComputerHelper(options: { stage: string; universal?: boolean; cacheDir?: string | null }): string | null {
  const swiftVersion = spawnSync("/usr/bin/env", ["swift", "--version"], { encoding: "utf8" });
  if (swiftVersion.status !== 0) {
    console.error("swift is not on PATH; building without the cast computer helper");
    return null;
  }
  const source = path.join(import.meta.dir, "../native/computer-use-macos");
  const configuration = options.universal === false ? "debug" : "release";
  const architectures = options.universal === false ? [] : ["--arch", "arm64", "--arch", "x86_64"];
  const swiftArgs = ["swift", "build", "-c", configuration, ...architectures, "--package-path", source, "--scratch-path", path.join(options.stage, "swift")];
  const compile = () => {
    const binPath = spawnSync("/usr/bin/env", [...swiftArgs, "--show-bin-path"], { encoding: "utf8" });
    if (binPath.status !== 0) throw new Error(`swift build --show-bin-path failed (${binPath.status})`);
    const result = spawnSync("/usr/bin/env", swiftArgs, { stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`swift build failed (${result.status ?? result.signal})`);
    return path.join(binPath.stdout.trim(), "codecast-computer");
  };
  return options.cacheDir
    ? reuseOrCompileHelper(options.cacheDir, helperBuildKey(source, `${swiftVersion.stdout}\n${configuration} ${architectures.join(" ")}`), compile)
    : compile();
}

/**
 * The helper's compiled binary depends only on its Swift sources, the Swift toolchain and the build arguments, so the
 * machine that builds releases keeps it (computer-helper-release.ts passes a cache directory) and skips the compile
 * when all three match: 17s on an idle Mac, most of two minutes on the loaded signing Mac. The key hashes the files'
 * contents, so an uncommitted edit builds afresh. The bundle around the binary (this release's version in Info.plist,
 * the icon, the entitlements) is still made and signed on every build.
 */
export function helperBuildKey(source: string, toolchain: string): string {
  const hash = createHash("sha256").update(toolchain);
  const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.name !== ".build" && e.name !== ".swiftpm")
    .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.isFile() ? [path.join(dir, e.name)] : []));
  for (const file of walk(source).sort()) hash.update(`\0${path.relative(source, file)}\0`).update(fs.readFileSync(file));
  return hash.digest("hex").slice(0, 32);
}

/** The binary kept for `key` (machine-build-cache.ts), else `compile()`'s, kept for next time; the three most recently used keys stay. */
export function reuseOrCompileHelper(cacheDir: string, key: string, compile: () => string): string {
  const entry = findEntry(cacheDir, key, [HELPER_BINARY]);
  if (entry) {
    console.error(`cast computer helper: reused the binary this machine compiled from the same sources (${key.slice(0, 12)})`);
    return path.join(entry, HELPER_BINARY);
  }
  const binary = compile();
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    keepEntry(cacheDir, key, { [HELPER_BINARY]: binary }, 3);
  } catch (err) {
    console.error(`cast computer helper: not kept for reuse (${err instanceof Error ? err.message : String(err)})`);
  }
  return binary;
}

if (import.meta.main) {
  const cacheDir = helperCacheDir(process.env);
  if (cacheDir) {
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), "cast-helper-compile-"));
    try {
      compileComputerHelper({ stage, cacheDir });
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
}
