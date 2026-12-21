/**
 * AXe 2.3 ordinary-input recovery. The caller holds Cast's device mutation lock.
 * Never dispatch input here. A fresh guest does not prove the old command completed.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  parseInputDisplay, readInputStop, removeInputStopIfUnchanged,
  syncInputDirectory, writeInputEvidenceFile, type DisplayObservation, type InputStopRecord,
} from "./input.js";

type Awaitable<T> = T | Promise<T>;
type ObjectValue = Record<string, unknown>;
const object = (v: unknown): ObjectValue | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? v as ObjectValue : undefined;
const uuid = (v: unknown): v is string =>
  typeof v === "string" && /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(v);
const bootIdentity = (v: unknown): v is string => typeof v === "string" && /^\d+:\d+:\d+$/.test(v);
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const uid = () => {
  if (!process.getuid) throw new Error("Recovery requires Unix file ownership");
  return process.getuid();
};
function requireProof(value: unknown, message: string): asserts value {
  if (!value) throw new Error(`Input recovery refused: ${message}`);
}

export interface AxeRecoveryPaths {
  directory: string;
  endpoint: string;
  quarantinePath: string;
  leasePath: string;
}

/** Run once at the production boundary and cache the result, not node realpath(). */
export const AXE_TEMP_DIRECTORY_PROBE =
  "import Foundation\nprint(URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true).resolvingSymlinksInPath().path)";

/** AXe HIDBroker.swift:22-54. Foundation's /var versus /private spelling matters. */
export function axeRecoveryPaths(udid: string, foundationTempDir: string, userID = uid()): AxeRecoveryPaths {
  requireProof(uuid(udid) && path.isAbsolute(foundationTempDir) && !foundationTempDir.includes("\0")
    && Number.isSafeInteger(userID) && userID >= 0, "invalid endpoint identity");
  const fnv = (text: string) => {
    let value = 0xcbf29ce484222325n;
    for (const byte of Buffer.from(text)) value = BigInt.asUintN(64, (value ^ BigInt(byte)) * 0x100000001b3n);
    return value.toString(16);
  };
  const name = `${fnv(udid.toUpperCase())}-${fnv("/candidate-device-input")}-v3.sock`;
  for (const root of [foundationTempDir, "/tmp"]) {
    const directory = path.join(root, `axe-hid-${userID}`), endpoint = path.join(directory, name);
    if (Buffer.byteLength(endpoint) < 104)
      return { directory, endpoint, quarantinePath: `${endpoint}.quarantine.json`, leasePath: `${endpoint}.lifetime.lock` };
  }
  throw new Error("AXe input endpoint exceeds sockaddr_un");
}

function privateDirectory(directory: string): void {
  const info = fs.lstatSync(directory);
  requireProof(info.isDirectory() && info.uid === uid() && (info.mode & 0o077) === 0, "directory is not private");
}
function makeDirectory(directory: string): void {
  try { privateDirectory(directory); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    privateDirectory(path.dirname(directory));
    fs.mkdirSync(directory, { mode: 0o700 });
    syncInputDirectory(path.dirname(directory));
    privateDirectory(directory);
  }
}

export interface PinnedRecoveryFile {
  path: string;
  text: string;
  sha256: string;
  device: number;
  inode: number;
}
function readPinned(file: string, maximumLinks = 1): PinnedRecoveryFile | undefined {
  let descriptor: number;
  try {
    privateDirectory(path.dirname(file));
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = fs.fstatSync(descriptor);
    requireProof(info.isFile() && info.uid === uid() && (info.mode & 0o077) === 0
      && info.nlink >= 1 && info.nlink <= maximumLinks && info.size > 0 && info.size <= 256 * 1024,
    "invalid evidence file");
    const bytes = fs.readFileSync(descriptor), after = fs.fstatSync(descriptor), named = fs.lstatSync(file);
    requireProof(after.size === info.size && after.mtimeMs === info.mtimeMs && bytes.length === info.size
      && Buffer.from(bytes.toString("utf8")).equals(bytes)
      && named.dev === info.dev && named.ino === info.ino && named.isFile(), "evidence changed while reading");
    return { path: file, text: bytes.toString("utf8"), sha256: sha(bytes), device: info.dev, inode: info.ino };
  } finally { fs.closeSync(descriptor); }
}
function sameFile(a: PinnedRecoveryFile | undefined, b: PinnedRecoveryFile): boolean {
  return !!a && a.sha256 === b.sha256 && a.device === b.device && a.inode === b.inode;
}
function writeOnce(file: string, text: string): void {
  const existing = readPinned(file);
  if (existing) requireProof(existing.text === text, "existing evidence differs");
  else writeInputEvidenceFile(file, text);
}

export interface AxeQuarantine extends PinnedRecoveryFile {
  record: ObjectValue;
  bootIdentity: string;
}
/** Only the pinned ordinary schema-2 protocol is understood; hinge and unknown records stay blocked. */
export function readAxeQuarantine(paths: AxeRecoveryPaths, udid: string): AxeQuarantine | undefined {
  const file = readPinned(paths.quarantinePath);
  if (!file) return undefined;
  const record = object(JSON.parse(file.text)), context = object(record?.context);
  const original = object(record?.originalRequest), expected = object(original?.expectedContext);
  requireProof(Buffer.byteLength(file.text) <= 64 * 1024 && record?.schemaVersion === 2 && record.simulatorUDID === udid
    && bootIdentity(record.bootIdentity) && uuid(record.requestID) && uuid(record.brokerID)
    && typeof record.developerDirectory === "string" && path.isAbsolute(record.developerDirectory)
    && typeof record.reason === "string" && record.reason.length > 0
    && record.hinge == null && record.observationCleanup == null && context
    && context.bootIdentity === record.bootIdentity && Number.isSafeInteger(context.screenID)
    && Number(context.screenID) > 0 && uuid(context.screenUUID)
    && record.screenID === context.screenID && record.screenUUID === context.screenUUID
    && ["logicalWidth", "logicalHeight", "nativePixelWidth", "nativePixelHeight", "scale"]
      .every(key => typeof context[key] === "number" && Number.isFinite(context[key]) && Number(context[key]) > 0)
    && [0, 90, 180, 270].includes(Number(context.rotationDegrees))
    && original?.version === 96 && original.requestID === record.requestID && original.operation === "complete"
    && original.token == null && original.hinge == null
    && (original.expectedContext == null || (expected && isDeepStrictEqual(expected, context))),
  "unsupported or inconsistent AXe quarantine");
  return { ...file, record, bootIdentity: record.bootIdentity };
}

export interface RecoveryBoundary {
  /** Recheck the caller's same pool or named-device custody; never acquire a different device. */
  assertOwned(): Awaitable<void>;
  readDisplay(udid: string): Awaitable<unknown>;
  shutdown(udid: string): Awaitable<void>;
  readState(udid: string): Awaitable<string | undefined>;
  boot(udid: string): Awaitable<void>;
  /** Hold the actual AXe common flock throughout action, not merely test availability. */
  withCommonLease<T>(leasePath: string, action: () => Promise<T>): Promise<T>;
}
interface Prepared {
  schema: "codecast.sim.recovery";
  version: 1;
  udid: string;
  stopSHA256: string;
  quarantine: PinnedRecoveryFile | null;
  archive: string | null;
  before: DisplayObservation;
  after: DisplayObservation;
}
interface ResetIntent {
  schema: "codecast.sim.recovery-reset";
  version: 1;
  udid: string;
  stopSHA256: string;
  quarantine: PinnedRecoveryFile | null;
  before: DisplayObservation;
}
export interface RecoveryResult {
  status: "guest_epoch_reset";
  inputReplayed: false;
  oldCommandCompletionProved: false;
  newIdentity: DisplayObservation;
  archive: string | null;
  receiptPath: string;
}
function hardware(panel: ObjectValue) {
  return [panel.identity, panel.nativePixelWidth, panel.nativePixelHeight, panel.pointScale];
}
function fresh(current: DisplayObservation, previous: DisplayObservation): void {
  requireProof(current.udid === previous.udid && current.bootIdentity === previous.bootIdentity
    && isDeepStrictEqual(current.panel, previous.panel) && current.startedUptime > previous.finishedUptime,
  "display changed or observation was reused");
}
async function display(boundary: RecoveryBoundary, udid: string): Promise<DisplayObservation> {
  // Production transport must bound read-only operations; never race a state-changing command.
  return parseInputDisplay(await boundary.readDisplay(udid), udid);
}
function savedDisplay(value: unknown, udid: string): DisplayObservation {
  const saved = object(value);
  return parseInputDisplay({
    requestedSimulatorUDID: saved?.udid, bootIdentity: saved?.bootIdentity,
    activePanel: saved?.panel, panels: [saved?.panel],
    readInterval: { startedUptime: saved?.startedUptime, finishedUptime: saved?.finishedUptime },
  }, udid);
}

/**
 * Requires the caller's per-device mutation lock. Reset intent precedes shutdown; a saved new epoch
 * resumes without another reboot, including when the process stopped before prepared proof.
 * AXe92bf SelectedHIDOwner:337-346 retires only when no action is in flight; its quarantined
 * shutdown sends no cleanup input. Final common-flock ownership proves all old input owners retired.
 */
export async function recoverInput(
  options: { udid: string; stopPath: string; paths: AxeRecoveryPaths },
  boundary: RecoveryBoundary,
): Promise<RecoveryResult> {
  const { udid, stopPath, paths } = options;
  requireProof(uuid(udid) && udid === udid.toUpperCase(), "UDID must be canonical");
  await boundary.assertOwned();
  privateDirectory(path.dirname(stopPath));
  let stopRecord = readInputStop(stopPath);
  if (!stopRecord) {
    requireProof(readAxeQuarantine(paths, udid), "no stopped input or quarantine to recover");
    stopRecord = { schema: "codecast.sim.input-stop", version: 1, id: randomUUID(), udid,
      command: "recovery", createdAt: new Date().toISOString(), state: "stopped" } satisfies InputStopRecord;
    writeInputEvidenceFile(stopPath, `${JSON.stringify(stopRecord)}\n`);
  }
  requireProof(stopRecord.udid === udid, "stop belongs to another simulator");
  const stop = readPinned(stopPath)!;
  const root = `${stopPath}.recovery`, journal = path.join(root, stop.sha256);
  makeDirectory(root); makeDirectory(journal);
  writeOnce(path.join(journal, "original-stop.json"), stop.text);
  const preparedPath = path.join(journal, "prepared.json");
  const saved = readPinned(preparedPath);
  const checkStop = () => requireProof(sameFile(readPinned(stopPath), stop), "Cast stop changed");

  const finish = async (proof: Prepared, alreadyHeld: boolean): Promise<RecoveryResult> => {
    requireProof(proof.schema === "codecast.sim.recovery" && proof.version === 1
      && proof.udid === udid && proof.stopSHA256 === stop.sha256
      && proof.after.udid === udid && bootIdentity(proof.after.bootIdentity)
      && proof.after.bootIdentity !== proof.before.bootIdentity
      && isDeepStrictEqual(hardware(proof.after.panel), hardware(proof.before.panel)),
    "invalid prepared recovery journal");
    checkStop(); await boundary.assertOwned();
    const current = await display(boundary, udid);
    fresh(current, proof.after);
    if (proof.quarantine) {
      const original = readPinned(path.join(journal, "original-quarantine.json"));
      requireProof(original?.sha256 === proof.quarantine.sha256
        && proof.quarantine.path === paths.quarantinePath
        && proof.archive === `${paths.quarantinePath}.recovered-${stop.sha256}`,
      "quarantine journal binding changed");
      const present = readPinned(paths.quarantinePath, 2);
      if (present) {
        requireProof(sameFile(present, proof.quarantine), "quarantine changed");
        const archived = readPinned(proof.archive!, 2);
        if (archived) requireProof(sameFile(archived, proof.quarantine), "archive collision");
        else fs.linkSync(paths.quarantinePath, proof.archive!); // Exclusive destination; no replacement.
        syncInputDirectory(paths.directory);
        requireProof(sameFile(readPinned(proof.archive!, 2), proof.quarantine)
          && sameFile(readPinned(paths.quarantinePath, 2), proof.quarantine), "archive identity changed");
        checkStop(); await boundary.assertOwned();
        fs.unlinkSync(paths.quarantinePath);
        syncInputDirectory(paths.directory);
      }
      requireProof(sameFile(readPinned(proof.archive!), proof.quarantine), "original archive is missing");
    } else requireProof(proof.archive === null, "unexpected archive in journal");

    const complete = async (): Promise<RecoveryResult> => {
      checkStop(); await boundary.assertOwned();
      requireProof(!readPinned(paths.quarantinePath), "quarantine appeared during recovery");
      const final = await display(boundary, udid);
      fresh(final, current);
      if (proof.quarantine)
        requireProof(sameFile(readPinned(proof.archive!), proof.quarantine), "archive changed");
      const result: RecoveryResult = {
        status: "guest_epoch_reset", inputReplayed: false, oldCommandCompletionProved: false,
        newIdentity: final, archive: proof.archive,
        receiptPath: path.join(journal, `verified-${randomUUID()}.json`),
      };
      writeInputEvidenceFile(result.receiptPath, `${JSON.stringify({ ...result, commonLeaseHeld: true })}\n`);
      // An fsync can be slow. Re-observe after it before allowing any new input.
      fresh(await display(boundary, udid), final);
      requireProof(!readPinned(paths.quarantinePath), "quarantine reappeared");
      if (proof.quarantine)
        requireProof(sameFile(readPinned(proof.archive!), proof.quarantine), "archive changed after proof");
      await boundary.assertOwned(); checkStop();
      removeInputStopIfUnchanged(stopPath, stop.text);
      return result;
    };
    return alreadyHeld ? complete() : boundary.withCommonLease(paths.leasePath, complete);
  };

  if (saved) {
    const proof = JSON.parse(saved.text) as Prepared;
    // No-quarantine recovery must own the lease even before considering a saved proof.
    return proof.quarantine ? finish(proof, false)
      : boundary.withCommonLease(paths.leasePath, () => finish(proof, true));
  }
  const quarantine = readAxeQuarantine(paths, udid);
  if (quarantine) writeOnce(path.join(journal, "original-quarantine.json"), quarantine.text);
  else requireProof(!readPinned(path.join(journal, "original-quarantine.json")), "original quarantine disappeared");
  const intentPath = path.join(journal, "reset-intent.json"), savedIntent = readPinned(intentPath);
  const reset = async (): Promise<RecoveryResult> => {
    const intent = savedIntent ? JSON.parse(savedIntent.text) as ResetIntent : undefined;
    if (savedIntent) requireProof(intent && intent.schema === "codecast.sim.recovery-reset" && intent.version === 1
      && intent.udid === udid && intent.stopSHA256 === stop.sha256
      && (intent.quarantine === null ? !quarantine
        : intent.quarantine.path === paths.quarantinePath && sameFile(quarantine, intent.quarantine)),
    "reset intent binding changed");
    const before = intent ? savedDisplay(intent.before, udid) : await display(boundary, udid);
    if (quarantine) {
      const context = object(quarantine.record.context)!;
      requireProof(isDeepStrictEqual(before.panel.identity,
        { displayID: context.screenID, uniqueID: context.screenUUID })
        && before.panel.nativePixelWidth === context.nativePixelWidth
        && before.panel.nativePixelHeight === context.nativePixelHeight
        && before.panel.pointScale === context.scale, "quarantine display identity differs");
    }
    const checkOriginal = () => {
      checkStop();
      requireProof(quarantine ? sameFile(readPinned(paths.quarantinePath), quarantine)
        : !readPinned(paths.quarantinePath), "quarantine changed before reset proof");
    };
    checkStop(); await boundary.assertOwned();
    if (!savedIntent) {
      const next: ResetIntent = { schema: "codecast.sim.recovery-reset", version: 1, udid,
        stopSHA256: stop.sha256, quarantine: quarantine ?? null, before };
      writeInputEvidenceFile(intentPath, `${JSON.stringify(next)}\n`);
    }
    const pinnedIntent = savedIntent ?? readPinned(intentPath)!;
    const checkReset = async () => {
      await boundary.assertOwned(); checkOriginal();
      requireProof(sameFile(readPinned(intentPath), pinnedIntent), "reset intent changed");
    };
    let first: DisplayObservation | undefined, needsShutdown = !savedIntent;
    if (savedIntent) {
      await checkReset();
      const state = await boundary.readState(udid);
      requireProof(state === "Booted" || state === "Shutdown", "guest reset state is not settled");
      if (state === "Booted") {
        first = await display(boundary, udid);
        if (first.bootIdentity === before.bootIdentity) {
          fresh(first, before);
          needsShutdown = true; first = undefined;
        }
      }
    }
    if (needsShutdown) {
      await checkReset();
      await boundary.shutdown(udid);
    }
    if (!first) {
      requireProof(await boundary.readState(udid) === "Shutdown", "guest shutdown is not confirmed");
      await checkReset();
      await boundary.boot(udid);
      first = await display(boundary, udid);
    }
    const after = await display(boundary, udid);
    fresh(after, first);
    requireProof(first.bootIdentity !== before.bootIdentity && first.bootIdentity !== quarantine?.bootIdentity
      && first.startedUptime > before.finishedUptime
      && isDeepStrictEqual(hardware(first.panel), hardware(before.panel)), "fresh guest epoch is not proved");
    const proof: Prepared = { schema: "codecast.sim.recovery", version: 1, udid,
      stopSHA256: stop.sha256, quarantine: quarantine ?? null,
      archive: quarantine ? `${paths.quarantinePath}.recovered-${stop.sha256}` : null, before, after };
    await checkReset();
    writeInputEvidenceFile(preparedPath, `${JSON.stringify(proof)}\n`);
    return finish(proof, !quarantine);
  };
  return quarantine ? reset() : boundary.withCommonLease(paths.leasePath, reset);
}

/** Darwin-only adapter; tests elsewhere inject a lease boundary. No process enumeration or signals. */
export async function withAxeInputLease<T>(
  leasePath: string, action: () => Promise<T>, timeoutMs = 5_000,
): Promise<T> {
  requireProof(process.platform === "darwin", "AXe common lease requires Darwin");
  requireProof(Number.isFinite(timeoutMs) && timeoutMs >= 0 && timeoutMs <= 30_000, "invalid lease timeout");
  const directory = path.dirname(leasePath);
  try { privateDirectory(directory); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // The AXe private directory may not exist when dispatch failed before starting AXe.
    try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (created) {
      if ((created as NodeJS.ErrnoException).code !== "EEXIST") throw created;
    }
    privateDirectory(directory); syncInputDirectory(path.dirname(directory));
  }
  const { dlopen, FFIType, read } = await import("bun:ffi");
  const native = dlopen("/usr/lib/libSystem.B.dylib", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    __error: { args: [], returns: FFIType.ptr },
  });
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(leasePath, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
    const info = fs.fstatSync(descriptor);
    requireProof(info.isFile() && info.uid === uid() && (info.mode & 0o077) === 0 && info.nlink === 1,
      "invalid common lease file");
    const deadline = performance.now() + timeoutMs;
    while (native.symbols.flock(descriptor, 2 | 4) !== 0) { // LOCK_EX | LOCK_NB
      const errno = read.i32(native.symbols.__error()!);
      requireProof(errno === 35 && performance.now() < deadline, "common input lease is busy or unavailable");
      await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(1, deadline - performance.now()))));
    }
    const named = fs.lstatSync(leasePath);
    requireProof(named.isFile() && named.dev === info.dev && named.ino === info.ino, "common lease path changed");
    return await action();
  } finally {
    if (descriptor !== undefined) {
      native.symbols.flock(descriptor, 8); // LOCK_UN
      fs.closeSync(descriptor);
    }
    native.close();
  }
}
