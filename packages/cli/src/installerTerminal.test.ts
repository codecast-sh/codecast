import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { publicKeyToBase64, signManifest } from "@platform/cli-kit/update";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DARWIN_RELEASE_REQUIREMENT, MANIFEST_SIGNED_SH, RELEASE_MANIFEST_SIGNING, VERSION_FLOOR_SH } from "./releaseTrust.js";

const installer = process.env.CAST_INSTALLER_TEST_SCRIPT ?? resolve(import.meta.dir, "../../web/public/install.sh");
const driver = join(import.meta.dir, "test-helpers/installerTerminal.py");
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

interface ManifestFault {
  linuxWithoutVerifier?: boolean;
  invalidAppleSignature?: boolean;
  /** Publish a digest that does not match the served binary. */
  wrongDigest?: boolean;
  /** Point the manifest's binary at another host. */
  foreignUrl?: boolean;
  /** Leave this platform out of the manifest entirely. */
  missingPlatform?: boolean;
  /** Change the manifest after the release key signed it. */
  altered?: boolean;
  /** Serve no signature at all. */
  unsigned?: boolean;
  /** A newer cast is already installed. */
  newerInstalled?: boolean;
  replayedBinary?: boolean;
}

interface PathSetup {
  stockMac?: boolean;
  /** A Windows-side `cast` WSL sees on the PATH it appends: the npm launcher, or another program. */
  windowsCast?: "npm" | "other";
  /** An unrelated `cast` later on the PATH, which no new shell reaches before ours. */
  laterCast?: boolean;
}

/** Stands in for the release key: the installer under test pins its public half. */
const KEY = generateKeyPairSync("ed25519");
const PEM = KEY.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const [KEY_ID, PINNED] = Object.entries(RELEASE_MANIFEST_SIGNING.keys)[0]!;

const RELEASE_HOST = "https://dl.codecast.sh";

/** The platform key install.sh will compute on this machine. */
function platformKey() {
  const os = process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  return `${os}-${arch}`;
}

function install(mode: string, token = "", existingLogin = false, fault: ManifestFault = {}, paths: PathSetup = {}) {
  const home = mkdtempSync(join(tmpdir(), "cast installer "));
  homes.push(home);
  const bin = join(home, "bin");
  mkdirSync(bin);
  if (existingLogin) {
    mkdirSync(join(home, ".codecast"));
    writeFileSync(join(home, ".codecast/config.json"), "{}");
  }
  const resultPath = join(home, "result.json");
  const binary = join(home, "prompt");
  writeFileSync(binary, `#!${process.execPath}
import { confirm } from ${JSON.stringify(import.meta.resolve("@inquirer/prompts"))};
import { writeFileSync } from "node:fs";
const result = { args: process.argv.slice(2), interactive: process.stdin.isTTY === true };
if (result.args[0] === "--version") {
  console.log("${fault.replayedBinary ? "8.0.0" : "9.9.9"}");
  process.exit(0);
}
if (result.args[0] !== "start" && result.interactive) {
  result.syncAll = await confirm({ message: "Sync all projects? (recommended)", default: true });
  result.memory = await confirm({ message: "Keep agent memory enabled?", default: true });
}
writeFileSync(process.env.INSTALL_TEST_RESULT, JSON.stringify(result));
`, { mode: 0o755 });
  // The fake curl serves the release manifest for latest.json and copies the
  // fixture binary for any -o download, so the installer's manifest read and
  // digest check run for real against bytes the test controls.
  const digest = createHash("sha256").update(readFileSync(binary)).digest("hex");
  const platform = fault.linuxWithoutVerifier ? "Linux" : fault.invalidAppleSignature || paths.stockMac ? "Darwin" : null;
  const key = platform ? platformKey().replace(/^[^-]+/, platform.toLowerCase()) : platformKey();
  if (platform) {
    writeFileSync(join(bin, "uname"), `#!/bin/sh\nif [ "$1" = -s ]; then echo ${platform}; else /usr/bin/uname "$@"; fi\n`, { mode: 0o755 });
    writeFileSync(join(bin, "openssl"), "#!/bin/sh\necho LibreSSL\n", { mode: 0o755 });
  }
  const manifestPath = join(home, "latest.json");
  const entry = {
    url: `${fault.foreignUrl ? "https://mirror.example.net" : RELEASE_HOST}/cli/releases/v9.9.9/abc/codecast-${key}`,
    sha256: fault.wrongDigest ? "00".repeat(32) : digest,
  };
  const manifest = JSON.stringify({
    version: "9.9.9",
    released: "2026-09-23T00:00:00Z",
    binaries: fault.missingPlatform ? { "windows-x64": entry } : { [key]: entry },
  }, null, 2);
  writeFileSync(manifestPath, fault.altered ? manifest.replace("9.9.9", "9.9.8") : manifest);
  if (!fault.unsigned) writeFileSync(`${manifestPath}.sig`, JSON.stringify({ signatures: [signManifest(new TextEncoder().encode(manifest), PEM, KEY_ID)] }));
  const script = join(home, "install.sh");
  writeFileSync(script, readFileSync(installer, "utf8").replaceAll(PINNED, publicKeyToBase64(KEY.publicKey)));
  writeFileSync(join(bin, "codesign"), `#!/bin/sh\n[ "$3" = -R ] && [ "$4" = '=${DARWIN_RELEASE_REQUIREMENT}' ] || exit 2\nexit ${fault.invalidAppleSignature ? 1 : 0}\n`, { mode: 0o755 });
  if (fault.newerInstalled || fault.replayedBinary) {
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(join(home, ".local/bin/codecast"), `#!/bin/sh\necho ${fault.replayedBinary ? "9.0.0" : "10.0.0"}\n`, { mode: 0o755 });
  }
  writeFileSync(join(bin, "curl"), `#!/bin/sh
for a in "$@"; do
  case "$a" in
    */latest.json) cat "$INSTALL_TEST_MANIFEST"; exit 0 ;;
    */latest.json.sig) cat "$INSTALL_TEST_MANIFEST.sig" 2>/dev/null; exit $? ;;
  esac
done
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    cp "$INSTALL_TEST_BINARY" "$2"
    exit 0
  fi
  shift
done
exit 1
`, { mode: 0o755 });
  const extraPath: string[] = [];
  const windowsCast = join(home, "mnt/c/nvm4w/nodejs/cast");
  if (paths.windowsCast) {
    mkdirSync(join(home, "mnt/c/nvm4w/nodejs"), { recursive: true });
    // The POSIX launcher npm writes on Windows next to cast.cmd.
    const target = paths.windowsCast === "npm" ? "node_modules/@codecast-sh/cli/bin/codecast.js" : "node_modules/other-cast/cli.js";
    for (const name of ["cast", "codecast"]) {
      writeFileSync(join(home, "mnt/c/nvm4w/nodejs", name), `#!/bin/sh\nexec node  "$basedir/${target}" "$@"\n`, { mode: 0o755 });
    }
    extraPath.push(join(home, "mnt/c/nvm4w/nodejs"));
  }
  const laterCast = join(home, "later/cast");
  if (paths.laterCast) {
    mkdirSync(join(home, "later"));
    writeFileSync(laterCast, "#!/bin/sh\n", { mode: 0o755 });
    extraPath.push(join(home, "later"));
  }
  const env = {
    HOME: home,
    PATH: [bin, "/usr/bin", "/bin", ...extraPath].join(":"),
    CAST_INSTALLER_RETRY_SECONDS: "0",
    CAST_INSTALLER_WINDOWS_MOUNT: join(home, "mnt"),
    SHELL: "/bin/sh",
    TERM: "xterm-256color",
    TMPDIR: home,
    INSTALL_TEST_BINARY: binary,
    INSTALL_TEST_MANIFEST: manifestPath,
    INSTALL_TEST_RESULT: resultPath,
  };
  const options = join(home, "options.json");
  const report = join(home, "terminal.json");
  writeFileSync(options, JSON.stringify({ script, token, mode, env, report }));
  const { stdout, stderr, status } = spawnSync(Bun.which("python3")!, [driver, options], { encoding: "utf8", timeout: 25_000 });
  expect(stderr).toBe("");
  expect(status, stdout).toBe(0);
  const terminal = JSON.parse(readFileSync(report, "utf8")) as { status: number; output: string };
  const faulted = Object.values(fault).some(Boolean);
  expect(terminal.status, terminal.output).toBe(faulted ? 1 : 0);
  return {
    ...terminal,
    installed: existsSync(join(home, ".local/bin/cast")),
    windowsCastKept: existsSync(windowsCast),
    laterCastKept: existsSync(laterCast),
    result: existsSync(resultPath) ? JSON.parse(readFileSync(resultPath, "utf8")) : null,
  };
}

describe.skipIf(process.platform === "win32" || !Bun.which("python3"))("installer terminal input", () => {
  for (const token of ["", "fixture-token"]) {
    for (const mode of ["piped", "direct", "stdout-only", "stderr-only"]) {
      test(`${token ? "token login" : "browser auth"} accepts two answers with ${mode} input`, () => {
        const result = install(mode, token);
        expect(result.installed).toBe(true);
        expect(result.result).toEqual({
          args: token ? ["login", token] : ["auth"], interactive: true, syncAll: false, memory: true,
        });
      }, 30_000);
    }
  }

  test("a headless token install invokes noninteractive login", () => {
    const result = install("headless", "fixture-token");
    expect(result.installed).toBe(true);
    expect(result.result).toEqual({ args: ["login", "fixture-token"], interactive: false });
  }, 30_000);

  test("a headless fresh install prints the sign-in command", () => {
    const result = install("headless");
    expect(result.installed).toBe(true);
    expect(result.result).toBeNull();
    expect(result.output).toContain("Run 'cast auth' to authenticate and start syncing.");
  }, 30_000);

  test("an existing login still starts the daemon", () => {
    const result = install("headless", "", true);
    expect(result.installed).toBe(true);
    expect(result.result).toEqual({ args: ["start"], interactive: false });
  }, 30_000);

  test("a binary whose digest does not match the manifest is never installed", () => {
    const result = install("headless", "fixture-token", false, { wrongDigest: true });
    expect(result.installed).toBe(false);
    expect(result.result).toBeNull();
    expect(result.output).toContain("does not match the release manifest");
  }, 30_000);

  test("a manifest that names a binary on another host is refused before download", () => {
    const result = install("headless", "", false, { foreignUrl: true });
    expect(result.installed).toBe(false);
    expect(result.output).toContain("outside https://dl.codecast.sh");
  }, 30_000);

  test("a Windows npm cast seen from WSL is named with its uninstall command, never deleted", () => {
    const result = install("headless", "", false, {}, { windowsCast: "npm" });
    expect(result.installed).toBe(true);
    expect(result.windowsCastKept).toBe(true);
    expect(result.output).toContain("Windows has its own cast in");
    expect(result.output).toContain("npm uninstall -g @codecast-sh/cli");
    expect(result.output.match(/Windows has its own/g)?.length).toBe(1);
  }, 30_000);

  test("another Windows cast gets the warning without the npm command", () => {
    const result = install("headless", "", false, {}, { windowsCast: "other" });
    expect(result.windowsCastKept).toBe(true);
    expect(result.output).toContain("Windows has its own cast in");
    expect(result.output).not.toContain("npm uninstall");
  }, 30_000);

  test("a cast that no new shell reaches before ours is left alone", () => {
    const result = install("headless", "", false, {}, { laterCast: true });
    expect(result.laterCastKept).toBe(true);
    expect(result.output).not.toContain("Removing stale install");
  }, 30_000);

  // A Mac's own openssl is LibreSSL, which cannot check the manifest; Apple's signature stands in there.
  const canVerify = /^OpenSSL ([3-9]|\d\d)/.test(spawnSync("openssl", ["version"], { encoding: "utf8" }).stdout ?? "");
  for (const fault of ["altered", "unsigned"] as const) {
    test.skipIf(!canVerify)(`a manifest the release key did not sign is refused: ${fault}`, () => {
      const result = install("headless", "", false, { [fault]: true });
      expect(result.installed).toBe(false);
      expect(result.output).toContain("no valid signature");
    }, 30_000);
  }

  test("a stock Mac refuses a signed older CLI advertised as an upgrade", () => {
    const result = install("headless", "", false, { replayedBinary: true }, { stockMac: true });
    expect(result.output).toContain("signed CLI version does not match");
    expect(result.installed).toBe(false);
    expect(result.result).toBeNull();
  }, 30_000);

  test("a stock Mac can install with the pinned Apple requirement and LibreSSL", () => {
    const result = install("headless", "", false, {}, { stockMac: true });
    expect(result.output).toContain("Verified the Apple signature.");
    expect(result.installed).toBe(true);
  }, 30_000);

  for (const [fault, reason] of [["linuxWithoutVerifier", "install OpenSSL 3"], ["invalidAppleSignature", "not signed by codecast"]] as const) {
    test(`refuses installation before running the download: ${fault}`, () => {
      const result = install("headless", "", false, { [fault]: true });
      expect(result.installed).toBe(false);
      expect(result.result).toBeNull();
      expect(result.output).toContain(reason);
    }, 30_000);
  }

  test("an older release never replaces a newer cast", () => {
    const result = install("headless", "", false, { newerInstalled: true });
    expect(result.installed).toBe(false);
    expect(result.output).toContain("older than the installed v10.0.0");
  }, 30_000);

  test("the installer holds the CLI's own checks, word for word", () => {
    expect(DARWIN_RELEASE_REQUIREMENT).toContain('identifier "sh.codecast.cli"');
    const script = readFileSync(installer, "utf8");
    for (const text of [MANIFEST_SIGNED_SH, VERSION_FLOOR_SH, `codesign --verify --strict -R '=${DARWIN_RELEASE_REQUIREMENT}'`]) expect(script).toContain(text);
  });

  test("a manifest without this platform is refused", () => {
    const result = install("headless", "", false, { missingPlatform: true });
    expect(result.installed).toBe(false);
    expect(result.output).toContain("no binary for");
  }, 30_000);
});
