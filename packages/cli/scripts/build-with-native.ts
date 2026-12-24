import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { computeDaemonBuildId, findRepoRoot } from "../src/daemonBuildIdCompute.js";
import { findEntry, keepEntry } from "./machine-build-cache.js";

const HELPER_BINARY = "codecast-computer";

const finalizeTargets = ["linux-x64", "windows-x64"];

/** Share payload preparation within a release job. Only Darwin embeds the Mac helpers. */
export function compileInvocations(argv: string[]): string[][] {
  const extra = argv.filter(arg => arg.startsWith("--also-"));
  if (!extra.length) return [argv];
  const first = argv.filter(arg => !arg.startsWith("--also-"));
  const targets = first.filter(arg => arg.startsWith("--target="));
  const outputs = first.filter(arg => arg.startsWith("--outfile="));
  const output = outputs[0]?.slice("--outfile=".length);
  const allowed = targets[0] === "--target=bun-darwin-arm64" ? ["darwin-x64"]
    : targets[0] === "--target=bun-linux-arm64" ? [...finalizeTargets] : [];
  if (!first.includes("--compile") || targets.length !== 1 || outputs.length !== 1 || !output) {
    throw new Error("Additional binaries require a single compile target and output");
  }
  const paths = new Set([path.resolve(output)]);
  const invocations = [first];
  for (const arg of extra) {
    const target = allowed.find(t => arg.startsWith(`--also-${t}=`));
    const file = arg.slice(arg.indexOf("=") + 1);
    if (!target || !file || paths.has(path.resolve(file))) throw new Error("Invalid or duplicate release output " + arg);
    allowed.splice(allowed.indexOf(target), 1);
    paths.add(path.resolve(file));
    invocations.push(first.map(flag => flag === targets[0] ? "--target=bun-" + target
      : flag === outputs[0] ? "--outfile=" + file : flag));
  }
  return invocations;
}

const invocations = import.meta.main ? compileInvocations(process.argv.slice(2)) : [[]];
const args = invocations[0]!;
const target = args.find((arg) => arg.startsWith("--target="))?.split("=")[1];

/**
 * Code splitting, for every compiled build (ct-49751).
 *
 * ct-49546 made the lazy command groups: `cast state` and `cast --help` reach
 * the group they need through an `await import()`, so the CLI no longer has to
 * evaluate every group to answer. Without `--splitting` that buys the binary
 * nothing — bun concatenates the dynamic imports into the one entry file, and
 * JSC parses the whole file before the first statement runs. With it, each
 * group lands in its own chunk that is read only when its verb runs.
 *
 * Measured on bun 1.4.4, darwin-arm64, on the tree at 4f2367cc5. The
 * deterministic half, `cast _boot-bytes` on two builds that differ only in
 * this flag: 5,679,974 bytes unsplit against 3,211 split in the release shape,
 * and 8,808,617 against 4,959 without `--minify`. The clock agrees but is
 * coarser — median of 11 runs, user+sys CPU, on ad-hoc signed artifacts:
 * `cast --help` 151 -> 76 ms, `cast state` 216 -> 146, `cast bogus` 202 ->
 * 128. Startup cost that is fixed per process is paid either way, which is why
 * the clock moves by about a half while the bytes move by three orders of
 * magnitude.
 *
 * It rides here rather than in build-binaries.sh so `build:binary` and any
 * ad-hoc compile get the same shape as a release. `computer-helper-release.ts`
 * asserts the split survived into the artifact, because a bun that stopped
 * splitting under `--compile` would cost the win silently.
 */
const SPLIT_COMPILED_BUILDS = args.includes("--compile") && !args.includes("--splitting");

/**
 * A compiled cast reads no .env from the directory it starts in. bun's default
 * for a standalone binary loads it, and everything that cast starts inherits
 * it: a runner started beside Union's backend .env handed its dead
 * GITHUB_TOKEN to every station it ran, and gh's credential helper took that
 * token over the host's own login, so every fetch was refused (Union
 * ct-102909). A project's CONVEX_URL would point the CLI at another backend
 * the same way, and a checkout's bunfig.toml preload would run as the user (ct-95521).
 */
export const COMPILED_ENV_ARGS = ["--no-compile-autoload-bunfig", "--no-compile-autoload-dotenv"];

/** COMPILED_ENV_ARGS for a compile, less the ones the caller already passes; a compile that turns either autoload back on is refused (ct-95521: a checkout's bunfig.toml preload ran as the user). */
export function compileIsolationArgs(argv: string[]): string[] {
  if (!argv.includes("--compile")) return [];
  const reenabled = argv.find((arg) => /^--compile-autoload-(bunfig|dotenv)\b/.test(arg));
  if (reenabled) throw new Error(`${reenabled} would let a compiled cast run a checkout's bunfig.toml or .env (ct-95521)`);
  return COMPILED_ENV_ARGS.filter((flag) => !argv.includes(flag));
}

/**
 * Files the CLI starts as a `new Worker`. Bun bundles a worker only when the
 * build names it as an entrypoint; otherwise the compiled binary has no such
 * module and the worker dies with `ModuleNotFound resolving
 * "/$bunfs/root/<name>"`. Every file here sits in `src/` beside `main.ts`.
 * `--root` pins the build root to `src/`, so the worker lands at the root of
 * the bundle, which is where `import.meta.url` points from any chunk. Without
 * it bun derives the root from how the entry paths are written, and a relative
 * `src/main.ts` beside an absolute worker path moves it up a level. Callers
 * name the worker by its built `.js` name, which also resolves to the `.ts`
 * file from source. `workerEntries.test.ts` holds every `new Worker` in `src/`
 * to this list and compiles the same layout in miniature.
 */
export const WORKER_ENTRIES = ["opencodeStorage.worker.ts"];
export function workerBuildArgs(srcDir: string, entries: string[] = WORKER_ENTRIES): string[] {
  return [...entries.map((name) => path.join(srcDir, name)), "--root", srcDir];
}
/**
 * `ws` stays a runtime import in a `--target=node` dist. Bun answers that
 * import with its own WebSocket, the one every source run uses; node finds
 * the package through the CLI's dependencies. Inlined, the package's client
 * upgrades through bun's `node:http`, which before bun 1.4 never hands it the
 * 101: every CDP connect failed "Unexpected server response: 101" on a host
 * whose bun was older, and `cast browser` with it.
 */
const EXTERNAL_WS = target === "node" ? ["--external", "ws"] : [];
const needsMac = needsMacHelper(target);
/**
 * Whether this build embeds the macOS helpers (the browser icon and the
 * computer helper app).
 *
 * A compiled binary names its platform in `--target`, and that decides. A
 * `--target=node` dist names none, so it falls to where the bundle will run:
 * the machine building it by default, or `CODECAST_BUNDLE_PLATFORM` when the
 * caller knows better. Provisioning builds a dist on a Mac for a Linux host,
 * where the universal Swift build is minutes of work for a payload that host
 * can never open.
 */
export function needsMacHelper(
  target: string | undefined,
  platform: string = process.platform,
  bundlePlatform: string | undefined = process.env.CODECAST_BUNDLE_PLATFORM,
): boolean {
  if (target?.includes("darwin")) return true;
  if (target?.includes("linux") || target?.includes("windows")) return false;
  return (bundlePlatform || platform) === "darwin";
}

const run = (command: string, argv: string[]) => {
  const result = spawnSync(command, argv, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.status ?? result.signal})`);
};

const packageVersion = () => JSON.parse(fs.readFileSync(path.join(import.meta.dir, "../package.json"), "utf8")).version as string;
/**
 * The daemon build id of the tree being compiled, as the define that carries it
 * into the bundle (src/daemonBuildId.ts). Hashed here rather than committed, so
 * it always matches what was compiled and no two changes conflict on it.
 */
export const daemonBuildIdDefine = (id = computeDaemonBuildId(findRepoRoot()).id) => ["--define", `CODECAST_DAEMON_BUILD_ID=${JSON.stringify(id)}`];

/**
 * The signed imsg this release published (imsg-release.ts build), as the define
 * src/imsg/pin.ts reads: the JSON of imsg.json, which build-binaries.sh exports
 * as CODECAST_IMSG_PIN, or "" when the build has no imsg. Every target gets it,
 * so `cast imsg enable` accepts only the bytes this release signed.
 */
export const imsgPinDefine = (pin = process.env.CODECAST_IMSG_PIN ?? "") => ["--define", `CODECAST_IMSG_PIN=${JSON.stringify(pin)}`];

const signIdentity = () => (process.env.CODECAST_SKIP_SIGN === "1" ? undefined : process.env.CODECAST_SIGN_IDENTITY);

/**
 * The codesign argv for one target. `runtime` is the hardened runtime, which
 * the browser icon helper and the computer helper bundle carry; a bun
 * `--compile` binary signs without it, the way build-binaries.sh signs the
 * CLI itself, because JSC needs to JIT. `entitlements` is a plist path.
 */
export function codesignArgs(opts: { identity?: string; identifier: string; runtime: boolean; entitlements?: string; target: string }): string[] {
  return [
    "--force",
    "--sign",
    opts.identity || "-",
    "--identifier",
    opts.identifier,
    ...(opts.runtime ? ["--options", "runtime"] : []),
    ...(opts.entitlements ? ["--entitlements", opts.entitlements] : []),
    ...(opts.identity ? ["--timestamp"] : []),
    opts.target,
  ];
}

/** Sign the way the browser icon helper is signed, then prove the signature reads back. */
export function signAndVerify(target: string, identifier: string, entitlements?: string, sign: (argv: string[]) => void = (argv) => run("/usr/bin/codesign", argv)) {
  sign(codesignArgs({ identity: signIdentity(), identifier, runtime: true, entitlements, target }));
  sign(["--verify", "--strict", target]);
}

export const COMPUTER_HELPER_BUNDLE_ID = "sh.codecast.computer";
export const COMPUTER_HELPER_BUNDLE_NAME = "codecast computer";
export const COMPUTER_HELPER_ICON = path.join(import.meta.dir, "../../electron/assets/icon.icns");

/**
 * Where the helper payload waits to be bundled. `helperPayload.ts` imports this
 * path as a file, so bun embeds whatever bytes sit here into the CLI.
 *
 * It is a tracked empty file, written for the length of a build and truncated
 * again afterwards. The design asks for a `--define` carrying base64, the way
 * `browser-icon.m` rides one, but that route is closed: the app bundle tar is
 * about 2.6 MB of base64 and the whole argv must fit in ARG_MAX, so `bun build`
 * dies with E2BIG. A bundled file asset has no such limit and is the same
 * mechanism `browser/appIdentity.ts` already uses for its icon.
 */
export const COMPUTER_HELPER_PAYLOAD = path.join(import.meta.dir, "../src/computer/helper.tar");

/**
 * Where the Codecast Chrome extension waits to be bundled, the same tracked
 * empty file pattern as the helper above. A cloud host has no human to
 * install the extension from the Web Store, so its Chrome loads the copy its
 * own CLI carries (src/browser/hostExtension.ts), which always matches the
 * bridge protocol of that CLI.
 */
export const BROWSER_EXTENSION_PAYLOAD = path.join(import.meta.dir, "../src/browser/extension.tar");

/** Tar the extension's shipped files (browser-extension/shipped.mjs) into the payload. */
export async function packBrowserExtension(output = BROWSER_EXTENSION_PAYLOAD): Promise<number> {
  const { SHIPPED } = await import("../../browser-extension/shipped.mjs");
  // COPYFILE_DISABLE keeps macOS tar from adding ._ resource-fork entries.
  run("/usr/bin/env", ["COPYFILE_DISABLE=1", "tar", "-cf", output, "-C", path.join(import.meta.dir, "../../browser-extension"), ...SHIPPED]);
  return fs.statSync(output).size;
}

/** The helper's Info.plist. LSUIElement keeps the socket mode out of the Dock;
 *  the display name is what the TCC dialog and the System Settings row show the
 *  human. Without NSAppleEventsUsageDescription macOS refuses the Messages
 *  Automation prompt silently instead of raising it. */
export function computerHelperInfoPlist(version: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>${COMPUTER_HELPER_BUNDLE_ID}</string>
  <key>CFBundleName</key><string>${COMPUTER_HELPER_BUNDLE_NAME}</string>
  <key>CFBundleDisplayName</key><string>${COMPUTER_HELPER_BUNDLE_NAME}</string>
  <key>CFBundleExecutable</key><string>codecast-computer</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
  <key>NSAccessibilityUsageDescription</key><string>codecast computer reads and controls app windows for the cast computer command you ran.</string>
  <key>NSAppleEventsUsageDescription</key><string>codecast sends your messages through Messages when you ask it to.</string>
</dict>
</plist>
`;
}

/** Under the hardened runtime an Apple event to another app is refused unless
 *  the responsible app carries this entitlement. imsg is downloaded apart from
 *  the helper (imsg-release.ts) and sends through osascript as the helper's
 *  child, so the helper is still the responsible app. */
export function computerHelperEntitlements(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.automation.apple-events</key><true/>
</dict>
</plist>
`;
}

/**
 * Compile the computer helper, wrap it in the app bundle that owns its TCC
 * grant, and write a tar of that bundle to `output`. A directory cannot be
 * embedded as one file, so the tar is the payload and the CLI unpacks it at the
 * fixed path.
 *
 * Writes an empty file when swift is absent, so a Linux build and a Mac without
 * Xcode both produce a working CLI that reports the feature unavailable. A
 * swift that is present and fails to compile is a hard error.
 */
export function buildComputerHelper(options: { stage: string; output: string; universal?: boolean; version?: string; cacheDir?: string | null }): number {
  const swiftVersion = spawnSync("/usr/bin/env", ["swift", "--version"], { encoding: "utf8" });
  if (swiftVersion.status !== 0) {
    console.error("swift is not on PATH; building without the cast computer helper");
    fs.writeFileSync(options.output, "");
    return 0;
  }
  const source = path.join(import.meta.dir, "../native/computer-use-macos");
  const configuration = options.universal === false ? "debug" : "release";
  const architectures = options.universal === false ? [] : ["--arch", "arm64", "--arch", "x86_64"];
  const swiftArgs = ["swift", "build", "-c", configuration, ...architectures, "--package-path", source, "--scratch-path", path.join(options.stage, "swift")];
  const compile = () => {
    const binPath = spawnSync("/usr/bin/env", [...swiftArgs, "--show-bin-path"], { encoding: "utf8" });
    if (binPath.status !== 0) throw new Error(`swift build --show-bin-path failed (${binPath.status})`);
    run("/usr/bin/env", swiftArgs);
    return path.join(binPath.stdout.trim(), "codecast-computer");
  };
  const binary = options.cacheDir
    ? reuseOrCompileHelper(options.cacheDir, helperBuildKey(source, `${swiftVersion.stdout}\n${configuration} ${architectures.join(" ")}`), compile)
    : compile();

  const bundle = path.join(options.stage, "bundle", `${COMPUTER_HELPER_BUNDLE_NAME}.app`);
  fs.mkdirSync(path.join(bundle, "Contents/MacOS"), { recursive: true });
  fs.copyFileSync(binary, path.join(bundle, "Contents/MacOS/codecast-computer"));
  fs.chmodSync(path.join(bundle, "Contents/MacOS/codecast-computer"), 0o755);
  fs.writeFileSync(path.join(bundle, "Contents/Info.plist"), computerHelperInfoPlist(options.version ?? packageVersion()));
  // The codecast icon, so Finder, the setup window and the System Settings
  // lists show codecast rather than a blank app.
  fs.mkdirSync(path.join(bundle, "Contents/Resources"), { recursive: true });
  fs.copyFileSync(COMPUTER_HELPER_ICON, path.join(bundle, "Contents/Resources/AppIcon.icns"));

  const entitlements = path.join(options.stage, "computer-helper.entitlements");
  fs.writeFileSync(entitlements, computerHelperEntitlements());
  signAndVerify(bundle, COMPUTER_HELPER_BUNDLE_ID, entitlements);

  run("/usr/bin/tar", ["-cf", options.output, "-C", path.dirname(bundle), path.basename(bundle)]);
  return fs.statSync(options.output).size;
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

/**
 * Delete the per-chunk `.map` files splitting leaves beside the outfile.
 *
 * They are build debris in an artifact directory: five targets writing about
 * 165 chunks each put ~500 files next to the five binaries, and `deploy.sh` and
 * `cut-cli-release.yml` both enumerate that directory by name. Nothing needs
 * them — a `--compile`d binary carries its own map and prints stack traces
 * against the original .ts files with no external map at all, for an eager
 * frame and a lazily imported one alike (checked on bun 1.4.4).
 */
function dropChunkSourcemaps(args: string[]) {
  const outfile = args.find((arg) => arg.startsWith("--outfile="))?.split("=")[1];
  if (!outfile) return;
  const dir = path.dirname(path.resolve(outfile));
  for (const name of fs.readdirSync(dir)) {
    // Only bun's hashed chunk names, so a map a human left here survives.
    if (/-[0-9a-z]{8}\.js\.map$/.test(name)) fs.rmSync(path.join(dir, name));
  }
}

if (import.meta.main) {
  // Only a real build owns a scratch directory; importing this file for its
  // exports must not leave one behind.
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "cast-native-build-"));
  try {
    let helper = "";
    if (needsMac) {
      if (process.platform !== "darwin") throw new Error("Build macOS CLI releases on a Mac to compile the browser icon helper");
      const binary = path.join(stage, "browser-icon");
      run("/usr/bin/clang", ["-Os", "-fobjc-arc", "-arch", "arm64", "-arch", "x86_64", "-mmacosx-version-min=11.0", "-framework", "AppKit", path.join(import.meta.dir, "../native/browser-icon.m"), "-o", binary]);
      signAndVerify(binary, "sh.codecast.browser-icon");
      helper = fs.readFileSync(binary).toString("base64");
      // Why: build-binaries.sh compiles five targets, so a per-target swift
      // build would tar different mtimes and give darwin-arm64 and darwin-x64
      // DIFFERENT helpers — two hashes for one release, and nothing to record
      // in the artifact manifest as the helper's identity. It builds the bundle
      // once and points this at it instead (ct-49524).
      const prebuilt = process.env.CODECAST_COMPUTER_HELPER_TAR;
      if (prebuilt) {
        fs.copyFileSync(prebuilt, COMPUTER_HELPER_PAYLOAD);
        console.error(`cast computer helper: ${fs.statSync(COMPUTER_HELPER_PAYLOAD).size} bytes embedded from ${prebuilt}`);
      } else {
        console.error(`cast computer helper: ${buildComputerHelper({ stage, output: COMPUTER_HELPER_PAYLOAD })} bytes embedded`);
      }
    } else {
      fs.writeFileSync(COMPUTER_HELPER_PAYLOAD, "");
    }
    console.error(`browser extension: ${await packBrowserExtension()} bytes embedded`);
    const shared = [
      ...compileIsolationArgs(args), ...workerBuildArgs(path.join(import.meta.dir, "../src")),
      ...(SPLIT_COMPILED_BUILDS ? ["--splitting"] : []), ...EXTERNAL_WS,
      "--define", `CODECAST_MAC_ICON_HELPER=${JSON.stringify(helper)}`, ...daemonBuildIdDefine(), ...imsgPinDefine(),
    ];
    for (const invocation of invocations) {
      run(process.execPath, ["build", ...invocation, ...shared]);
      if (SPLIT_COMPILED_BUILDS) dropChunkSourcemaps(invocation);
    }
  } finally {
    // Leave the tracked placeholder empty again: the payload belongs in the
    // built binary, never in the working tree.
    fs.writeFileSync(COMPUTER_HELPER_PAYLOAD, "");
    fs.writeFileSync(BROWSER_EXTENSION_PAYLOAD, "");
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
