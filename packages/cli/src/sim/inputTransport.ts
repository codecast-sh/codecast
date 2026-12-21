/** Production adapters for the one pool/named input path. No input retries. */
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { defaultConfigDir } from "../config/configDir.js";
import { acquireFileLock } from "../lockFile.js";
import { assertOwnedTarget } from "./pool.js";
import { AXE_TEMP_DIRECTORY_PROBE } from "./recovery.js";
import { axe, run, why, type RunResult } from "./simctl.js";
import { dispatchInputOnce, ensurePrivateInputDirectory, parseAxeOutput, readInputStop, syncInputDirectory, writeInputEvidenceFile, type InputBoundary, type InputExpectation, type InputResult } from "./input.js";

export function canonicalUdid(udid: string): string {
  if (!/^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(udid)) throw new Error("Expected a simulator UUID");
  return udid.toUpperCase();
}

export function inputStateDir(udid: string, env = process.env): string {
  const dir = path.join(env.SIM_STATE_DIR || path.join(defaultConfigDir(), "sim", "input"), canonicalUdid(udid));
  ensurePrivateInputDirectory(dir);
  return dir;
}
export const inputStopPath = (udid: string) => path.join(inputStateDir(udid), "stop.json");
export const simOperationLockPath = (udid: string, env = process.env) => path.join(inputStateDir(udid, env), "operation.lock");

/** The same serialization is held across input, mutations, release and recovery.
 * A dead CLI can lose this lock, but never its durable pre-dispatch stop. */
export async function lockSimOperation(udid: string): Promise<() => void> {
  return acquireFileLock(simOperationLockPath(udid), {
    waitMs: 0, staleMs: Infinity, describe: "cast sim operation",
  });
}

/** AXe 2.3 Tap.simulatorGestureArguments delegates a held tap to this exact
 * complete Touch, but drops --verbose. Invoke Touch directly so its structured
 * receipt reaches the same classifier. Never send a retained down/up pair. */
export function completeTapArgs(x: number, y: number, hold?: number): string[] {
  if (![x, y].every((n) => Number.isFinite(n) && n >= 0)) throw new Error("Tap coordinates must be finite and non-negative");
  if (hold === undefined) return ["tap", "-x", String(x), "-y", String(y)];
  if (!Number.isFinite(hold) || hold <= 0 || hold > 10) throw new Error("Hold must be above 0 and at most 10 seconds");
  return ["touch", "-x", String(x), "-y", String(y), "--down", "--up", "--delay", String(hold)];
}

/** Keep Foundation's exact spelling across CLI processes. realpath is only an
 * identity check: substituting its /private/var spelling changes AXe's endpoint. */
export function cachedFoundationTempDir(cacheFile: string, developerDirectory: string, tempDirectory: string,
  probe: () => string): string {
  const validPath = (v: unknown): v is string =>
    typeof v === "string" && path.isAbsolute(v) && !/[\0\r\n]/.test(v);
  if (!validPath(developerDirectory) || !validPath(tempDirectory)) throw new Error("Invalid Foundation cache identity");
  const realTemp = fs.realpathSync(tempDirectory);
  const identity = JSON.stringify([1, process.getuid?.(), os.release(), developerDirectory, tempDirectory, realTemp]);
  ensurePrivateInputDirectory(path.dirname(cacheFile));
  let cached: { identity?: unknown; directory?: unknown } | undefined;
  try {
    const fd = fs.openSync(cacheFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const info = fs.fstatSync(fd);
      if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > 4096)
        throw new Error("Unsafe Foundation temporary-directory cache");
      try { cached = JSON.parse(fs.readFileSync(fd, "utf8")); } catch { /* Recompute a damaged cache. */ }
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const matchesTemp = (v: unknown): v is string => {
    if (!validPath(v)) return false;
    try { return fs.realpathSync(v) === realTemp; } catch { return false; }
  };
  if (cached?.identity === identity && matchesTemp(cached.directory)) return cached.directory;
  const directory = probe();
  if (!matchesTemp(directory)) throw new Error("Foundation temporary directory does not match this process's temp directory");
  const parent = path.dirname(cacheFile);
  ensurePrivateInputDirectory(parent);
  const staging = path.join(parent, `.foundation-${randomUUID()}.tmp`);
  try {
    writeInputEvidenceFile(staging, JSON.stringify({ identity, directory }) + "\n");
    // Unlike the config writer, rename this directory entry itself. Never
    // resolve a destination symlink introduced while the Swift probe ran.
    fs.renameSync(staging, cacheFile);
    syncInputDirectory(parent);
  } finally {
    try { fs.unlinkSync(staging); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return directory;
}

export function foundationTempDir(): string {
  if (process.platform !== "darwin") throw new Error("Simulator recovery requires macOS");
  const developer = run("xcode-select", ["--print-path"], { timeoutMs: 5_000 });
  if (!developer.ok) throw new Error(`Cannot identify selected Xcode: ${why(developer)}`);
  let tempDirectory = process.env.TMPDIR;
  if (!tempDirectory) {
    const temp = run("getconf", ["DARWIN_USER_TEMP_DIR"], { timeoutMs: 5_000 });
    if (!temp.ok) throw new Error(`Cannot identify user temporary directory: ${why(temp)}`);
    tempDirectory = temp.stdout.trim();
  }
  return cachedFoundationTempDir(path.join(defaultConfigDir(), "sim", "foundation-temp", "cache.json"),
    developer.stdout.trim(), tempDirectory, () => {
      const r = run("xcrun", ["swift", "-e", AXE_TEMP_DIRECTORY_PROBE], { timeoutMs: 30_000 });
      if (!r.ok) throw new Error(`Cannot resolve AXe's Foundation temporary directory: ${why(r)}`);
      return r.stdout.trim();
    });
}

export function requireAxeVersion(): void {
  const r = axe(["--version"], { timeoutMs: 5_000 });
  if (!r.ok || !/^v?2\.3\.0$/.test(r.stdout.trim()))
    throw new Error("Safe input/recovery currently requires AXe 2.3.0; set AXE_BIN to that version");
}

export function unwrapAxeRead(r: RunResult, command: string): unknown {
  const parsed = parseAxeOutput(r);
  if (!r.ok || !parsed || parsed.didError || parsed.command !== command)
    throw new Error(`AXe ${command} did not return a valid read: ${why(r)}`);
  return (parsed.envelope.data as Record<string, unknown>).result;
}

type AxeRunner = typeof axe;
export function readDisplay(udid: string, transport: AxeRunner = axe): unknown {
  return unwrapAxeRead(transport(["displays", "--udid", udid, "--verbose", "--output", "json"], { timeoutMs: 5_000 }), "displays");
}
export function readUi(udid: string, transport: AxeRunner = axe): unknown {
  // describe-ui's ordinary output is the root array, unlike input envelopes.
  const r = transport(["describe-ui", "--udid", udid], { timeoutMs: 5_000 });
  if (!r.ok) throw new Error(`UI observation failed: ${why(r)}`);
  const value = JSON.parse(r.stdout);
  if (!Array.isArray(value) || !value.length) throw new Error("Missing UI observation");
  return value;
}

/** The transport injection keeps Bun tests off the simulator while exercising
 * the exact production argv, stdin, envelopes and timeout contracts. */
export function createInputBoundary(udid: string, input?: string, transport: AxeRunner = axe): InputBoundary {
  return {
    dispatch: (command) => transport([...command, "--verbose", "--output", "json"], { timeoutMs: 120_000, input }),
    readDisplay: (id) => { if (id !== udid) throw new Error("Input display target changed"); return readDisplay(id, transport); },
    readUi: (id) => { if (id !== udid) throw new Error("Input UI target changed"); return readUi(id, transport); },
    settle: sleep,
  };
}

export async function assertInputReady(udid: string): Promise<void> {
  udid = canonicalUdid(udid);
  if (readInputStop(inputStopPath(udid))) throw new Error("Input outcome is unresolved; inspect the receipt, then cast sim recover --reboot. Never replay it");
  const { axeRecoveryPaths, readAxeQuarantine } = await import("./recovery.js");
  if (readAxeQuarantine(axeRecoveryPaths(udid, foundationTempDir()), udid))
    throw new Error("AXe input is quarantined; cast sim recover --reboot");
}

/** Called while the CLI holds lockSimOperation, for both pool and named targets. */
export async function runSimInput(udid: string, args: readonly string[], opts: {
  expectedEffect?: InputExpectation; input?: string;
} = {}): Promise<InputResult> {
  udid = canonicalUdid(udid);
  assertOwnedTarget(udid);
  requireAxeVersion();
  await assertInputReady(udid);
  return dispatchInputOnce({
    udid, args: [...args, "--udid", udid], stopPath: inputStopPath(udid), expectedEffect: opts.expectedEffect,
    boundary: createInputBoundary(udid, opts.input),
  });
}
