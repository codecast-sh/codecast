/**
 * One input dispatch, with durable custody of ambiguous results. Observation
 * retries never send input. Callers serialize this and recovery under the same
 * device lock; the exclusive stop file also refuses overlapping input calls.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { RunResult } from "./simctl.js";
import { flattenUi, type UiElement } from "./ui.js";

export const INPUT_COMMANDS = ["tap", "touch", "swipe", "type", "button", "gesture", "key", "key-sequence", "key-combo"] as const;
export type InputCommand = typeof INPUT_COMMANDS[number];
export type InputStatus = "delivered" | "no_input" | "observation_unavailable" | "cleanup_uncertain" | "quarantined" | "unknown";
export interface InputClassification { status: InputStatus; reason: string }
type ObjectValue = Record<string, unknown>;
export interface ParsedAxeOutput {
  envelope: ObjectValue;
  command: string;
  didError: boolean;
  errorCode?: string;
  receipt?: ObjectValue;
}

function object(value: unknown): ObjectValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : undefined;
}
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const count = (value: unknown): value is number => finite(value) && Number.isSafeInteger(value) && value >= 0;

/** Only the complete ordinary contact primitive; no retained-contact modes. */
function assertCompleteTouchArgs(args: readonly string[], udid: string): void {
  const allowed = new Set(["-x", "-y", "--down", "--up", "--delay", "--udid"]), seen = new Set<string>();
  for (let i = 1; i < args.length; i++) {
    const flag = args[i];
    if (!allowed.has(flag) || seen.has(flag))
      throw new Error(`Complete touch does not accept unknown or duplicate option ${flag}`);
    seen.add(flag);
    if (flag === "--down" || flag === "--up") continue;
    const value = args[++i];
    if (flag === "--udid") {
      if (value !== udid) throw new Error("Input target differs from the held simulator");
    } else {
      const number = Number(value);
      if (value === undefined || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)
        || !Number.isFinite(number) || number < 0 || (flag === "--delay" && number > 10))
        throw new Error(`Complete touch ${flag} requires a finite nonnegative number${flag === "--delay" ? " at most 10" : ""}`);
    }
  }
  if (!["-x", "-y", "--down", "--up", "--udid"].every((flag) => seen.has(flag)))
    throw new Error("Complete touch requires -x X -y Y --down --up --udid for the held simulator");
}

/** Reject alternate targets, replay loops and output modes at the shared seam. */
export function assertSingleInputArgs(args: readonly string[], udid: string): void {
  if (!INPUT_COMMANDS.includes(args[0] as InputCommand)) throw new Error(`Only complete input is supported: ${INPUT_COMMANDS.join(", ")}`);
  if (args[0] === "touch") return assertCompleteTouchArgs(args, udid);
  const reserved = new Set(["--device-set", "--output", "--agent", "--input-mode", "--snapshot-id", "--ref",
    "--until-id", "--until-label", "--max-swipes", "--verbose", "--help", "-h", "--version"]);
  for (let i = 1; i < args.length && args[i] !== "--"; i++) {
    const [flag, value] = args[i].split("=", 2);
    // Pinned AXe Tap.simulatorGestureArguments drops verbose when delegating
    // hold/count/touches. Direct complete touch preserves the required receipt.
    if (args[0] === "tap" && ["--hold", "--count", "--touches"].includes(flag))
      throw new Error(`AXe tap ${flag} loses its verbose receipt; use cast sim tap --hold or complete touch -x X -y Y --down --up --udid UDID`);
    if (reserved.has(flag)) throw new Error(`Single-dispatch input does not accept ${flag}`);
    if (flag === "--udid") {
      const target = value ?? args[++i];
      if (target !== udid) throw new Error("Input target differs from the held simulator");
    }
  }
}

/** Parse the pinned AXe command envelope, never its human-facing message. */
export function parseAxeOutput(run: RunResult): ParsedAxeOutput | undefined {
  let envelope: ObjectValue | undefined;
  try { envelope = object(JSON.parse(run.stdout)); } catch { return undefined; }
  if (!envelope || envelope.schema !== "axe.output.command-result" || envelope.schemaVersion !== "1"
    || typeof envelope.command !== "string" || typeof envelope.didError !== "boolean" || !object(envelope.data)) return undefined;
  const error = object(envelope.error);
  if (envelope.didError && typeof error?.code !== "string") return undefined;
  if (!envelope.didError && envelope.error != null) return undefined;
  return { envelope, command: envelope.command, didError: envelope.didError,
    errorCode: typeof error?.code === "string" ? error.code : undefined,
    receipt: object(object(envelope.data)?.result) };
}

/** AXe 2.3 emits this enum/debug payload, a machine-produced wire format. */
function staleDisplay(receipt: ObjectValue): boolean {
  if (typeof receipt.error !== "string" || !/\bobservationUnavailable\(/.test(receipt.error)) return false;
  return /\bstaleSources=([^;"]+)/.exec(receipt.error)?.[1] === "display";
}

export function classifyAxeInput(run: RunResult): InputClassification {
  const parsed = parseAxeOutput(run);
  const result = (status: InputStatus, reason: string): InputClassification => ({ status, reason });
  if (!parsed) return result("unknown", "Missing or invalid structured AXe result");
  const receipt = parsed.receipt;
  const data = object(parsed.envelope.data)!;
  // ArgumentParser can reject before it creates any HID receipt. Do not call
  // that a stuck simulator, or trust an invalidArguments label over sent input.
  if (parsed.didError && parsed.errorCode === "invalidArguments" && !("result" in data) && !("results" in data)
    && !run.ok && run.status !== null && run.status !== 0) return result("no_input", "Arguments rejected before input");
  if (!receipt || !count(receipt.enqueuedEventCount) || typeof receipt.cleanup !== "string"
    || typeof receipt.outcome !== "string") return result("unknown", "Missing or invalid verbose input receipt");
  if (receipt.cleanup === "uncertain" || receipt.token != null || receipt.outcome === "retained" || receipt.outcome === "moved")
    return result("cleanup_uncertain", "Input may still be held or cleanup is uncertain");
  if (receipt.quarantine != null || parsed.errorCode === "quarantined")
    return result("quarantined", "AXe input quarantine remains in force");
  if (receipt.cleanup !== "notNeeded")
    return result("cleanup_uncertain", "Cleanup released possibly partial input; completion is not established");
  if (!run.ok || run.status !== 0 || parsed.didError || receipt.error != null) {
    if (parsed.didError && !run.ok && run.status !== null && run.status !== 0
      && receipt.enqueuedEventCount === 0
      && ["rejectedBeforeInput", "failedBeforeInput"].includes(receipt.outcome))
      return result("no_input", "Structured receipt proves rejection before input");
    if (parsed.didError && !run.ok && run.status !== null && run.status !== 0
      && receipt.enqueuedEventCount > 0 && receipt.outcome === "failedNoReplay" && staleDisplay(receipt))
      return result("observation_unavailable", "Input was released; fresh display and intended-effect evidence are required");
    return result("unknown", "Input completion is not established");
  }
  if (receipt.enqueuedEventCount > 0
    && ["enqueuedAndDrained", "endedAndDrained", "switchValueChangedObserved"].includes(receipt.outcome))
    return result("delivered", "AXe confirms completed input transport");
  return result("unknown", "Receipt does not establish complete input");
}

export interface DisplayObservation {
  udid: string;
  bootIdentity: string;
  panel: ObjectValue;
  startedUptime: number;
  finishedUptime: number;
}

/** The actual `displays --verbose` data.result, including its read interval. */
export function parseInputDisplay(raw: unknown, udid: string): DisplayObservation {
  const data = object(raw), panel = object(data?.activePanel), identity = object(panel?.identity);
  const interval = object(data?.readInterval);
  const panels = data?.panels;
  if (!data || data.requestedSimulatorUDID !== udid || typeof data.bootIdentity !== "string"
    || !/^\d+:\d+:\d+$/.test(data.bootIdentity) || !panel || !identity
    || !count(identity.displayID) || identity.displayID === 0
    || typeof identity.uniqueID !== "string" || !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(identity.uniqueID)
    || !Array.isArray(panels) || panels.length !== 1 || !same(panels[0], panel)
    || !["nativePixelWidth", "nativePixelHeight", "pointScale", "boundsWidth", "boundsHeight"].every((key) => finite(panel[key]) && panel[key] > 0)
    || panel.boundsOriginX !== 0 || panel.boundsOriginY !== 0
    || !["rot0", "rot90", "rot180", "rot270"].includes(String(panel.currentOrientation))
    || !finite(interval?.startedUptime) || !finite(interval.finishedUptime)
    || interval.startedUptime < 0 || interval.finishedUptime < interval.startedUptime)
    throw new Error("Display observation is invalid or does not identify the target");
  return { udid, bootIdentity: data.bootIdentity, panel,
    startedUptime: interval.startedUptime, finishedUptime: interval.finishedUptime };
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  const record = object(value);
  return record ? Object.fromEntries(Object.keys(record).sort().map((key) => [key, stable(record[key])])) : value;
}
function same(a: unknown, b: unknown): boolean { return JSON.stringify(stable(a)) === JSON.stringify(stable(b)); }
function sameDisplay(a: DisplayObservation, b: DisplayObservation): boolean {
  return a.udid === b.udid && a.bootIdentity === b.bootIdentity && same(a.panel, b.panel);
}

export type InputExpectation =
  | { kind: "label"; label: string }
  | { kind: "value"; id: string; value: string }
  | { kind: "movement"; id: string; axis: "x" | "y"; direction: 1 | -1; minDistance: number };
export interface InputObservation { display: DisplayObservation; ui: unknown; elements: UiElement[] }
type Awaitable<T> = T | Promise<T>;
export interface InputBoundary {
  dispatch(args: readonly string[]): Awaitable<RunResult>;
  /** Return unwrapped displays --verbose data.result and describe-ui roots. */
  readDisplay(udid: string): Awaitable<unknown>;
  readUi(udid: string): Awaitable<unknown>;
  settle(ms: number): Awaitable<void>;
}
export interface InputResult {
  classification: InputClassification;
  /** Keep the dispatch verdict even when later observations establish delivery. */
  dispatchClassification?: InputClassification;
  run?: RunResult;
  parsed?: ParsedAxeOutput;
  inputReplayed: false;
  effectObserved: boolean;
  stopped: boolean;
  receiptPath: string;
  before?: InputObservation;
  observations: InputObservation[];
  observationErrors: string[];
}
export type InputStopResult = Pick<InputResult,
  "classification" | "dispatchClassification" | "inputReplayed" | "effectObserved" | "stopped" | "receiptPath">;
export interface InputStopRecord {
  schema: "codecast.sim.input-stop";
  version: 1;
  id: string;
  udid: string;
  /** A legacy AXe quarantine can be adopted by recovery before Cast sent input. */
  command: InputCommand | "recovery";
  createdAt: string;
  state: "dispatch_started" | "stopped";
  /** Full results/UI can be large; the private receipt retains them in full. */
  result?: InputStopResult;
}

function readRegular(file: string): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error("Input stop is not a regular file");
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
}
export function readInputStop(stopPath: string): InputStopRecord | undefined {
  let raw: string;
  try { raw = readRegular(stopPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const record = object(JSON.parse(raw));
  if (!record || record.schema !== "codecast.sim.input-stop" || record.version !== 1
    || typeof record.id !== "string" || typeof record.udid !== "string" || typeof record.createdAt !== "string"
    || (record.command !== "recovery" && !INPUT_COMMANDS.includes(record.command as InputCommand))
    || !["dispatch_started", "stopped"].includes(String(record.state)))
    throw new Error("Invalid input stop record; preserve it for recovery");
  return record as unknown as InputStopRecord;
}
export function syncInputDirectory(dir: string): void {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (!fs.fstatSync(fd).isDirectory()) throw new Error("Input evidence parent is not a directory");
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}
/** Persist every new directory entry before its child can hold a durable stop.
 * Existing ancestors may be shared (for example /tmp); the final directory and
 * every newly created level must be private and owned. Never follow a symlink
 * at any level this helper opens, and never repair permissions on someone
 * else's existing directory.
 */
export function ensurePrivateInputDirectory(dir: string): void {
  const check = (directory: string, privateRequired: boolean): void => {
    const info = fs.lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink()
      || (privateRequired && ((info.mode & 0o077) !== 0 || !process.getuid || info.uid !== process.getuid())))
      throw new Error("Simulator input state must be a private, owned directory without symlinks");
  };
  const ensure = (directory: string, privateRequired: boolean): void => {
    const parent = path.dirname(directory);
    try { check(directory, privateRequired); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      ensure(parent, false);
      try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      check(directory, true);
    }
    syncInputDirectory(directory);
    // Also flush existing entries: a previous attempt may have stopped between
    // mkdir and its parent's fsync. A retry must not mistake existence for durability.
    if (parent !== directory) syncInputDirectory(parent);
  };
  ensure(path.resolve(dir), true);
}
export function writeInputEvidenceFile(file: string, text: string): void {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  syncInputDirectory(path.dirname(file));
}
/** Call only while holding the shared device mutation lock. */
export function removeInputStopIfUnchanged(stopPath: string, expectedText: string): void {
  if (readRegular(stopPath) !== expectedText) throw new Error("Input stop changed; preserve it for recovery");
  fs.unlinkSync(stopPath);
  syncInputDirectory(path.dirname(stopPath));
}
const encoded = (value: unknown) => `${JSON.stringify(value)}\n`;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Each observation is read-only and bounded even if an injected reader hangs. */
async function bounded<T>(read: () => Awaitable<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([Promise.resolve().then(read), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Input observation timed out")), 5_000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
async function observe(boundary: InputBoundary, udid: string): Promise<InputObservation> {
  const first = parseInputDisplay(await bounded(() => boundary.readDisplay(udid)), udid);
  const ui = await bounded(() => boundary.readUi(udid));
  if (!Array.isArray(ui) || ui.length === 0 || !ui.every((node) => object(node))) throw new Error("Invalid UI observation");
  const display = parseInputDisplay(await bounded(() => boundary.readDisplay(udid)), udid);
  if (!sameDisplay(first, display) || display.startedUptime <= first.finishedUptime)
    throw new Error("Display changed or reused an old read around the UI observation");
  return { display, ui, elements: exactUi(ui) };
}
/** Reuse the UI geometry parser, retaining exact strings for equality proofs. */
function exactUi(ui: unknown[]): UiElement[] {
  const elements = flattenUi(ui);
  let index = 0;
  const walk = (raw: unknown): void => {
    const node = object(raw);
    if (!node) return;
    if (typeof object(node.frame)?.x === "number") {
      const element = elements[index++];
      element.label = typeof node.AXLabel === "string" ? node.AXLabel : typeof node.title === "string" ? node.title : undefined;
      element.value = typeof node.AXValue === "string" ? node.AXValue : undefined;
      element.id = typeof node.AXUniqueId === "string" ? node.AXUniqueId : undefined;
    }
    if (Array.isArray(node.children)) node.children.forEach(walk);
  };
  ui.forEach(walk);
  return elements;
}
function visible(element: UiElement, display: DisplayObservation): boolean {
  const f = element.frame;
  // AXe's native display catalogue measures bounds in pixels; AX uses points.
  const width = Number(display.panel.boundsWidth) / Number(display.panel.pointScale);
  const height = Number(display.panel.boundsHeight) / Number(display.panel.pointScale);
  return [f.x, f.y, f.width, f.height].every(finite) && f.width > 0 && f.height > 0
    && f.x < width && f.y < height
    && f.x + f.width > 0 && f.y + f.height > 0;
}
function effect(expected: InputExpectation, before: InputObservation, after: InputObservation): unknown {
  const old = before.elements.filter((el) => visible(el, before.display));
  const current = after.elements.filter((el) => visible(el, after.display));
  if (expected.kind === "label") {
    return expected.label.length > 0 && !old.some((el) => el.label === expected.label)
      && current.some((el) => el.label === expected.label) ? { label: expected.label } : undefined;
  }
  const previous = old.filter((el) => el.id === expected.id), next = current.filter((el) => el.id === expected.id);
  if (!expected.id || previous.length !== 1 || next.length !== 1 || previous[0].type !== next[0].type) return undefined;
  if (expected.kind === "value") return previous[0].value !== expected.value && next[0].value === expected.value
    ? { id: expected.id, value: expected.value } : undefined;
  if (!finite(expected.minDistance) || expected.minDistance <= 0 || ![1, -1].includes(expected.direction)) return undefined;
  const delta = next[0].frame[expected.axis] - previous[0].frame[expected.axis];
  return delta * expected.direction >= expected.minDistance ? { id: expected.id, frame: next[0].frame } : undefined;
}
function receiptMatches(receipt: ObjectValue | undefined, display: DisplayObservation): boolean {
  const context = object(receipt?.context), identity = object(display.panel.identity);
  const rotations: Record<string, number> = { rot0: 0, rot90: 90, rot180: 180, rot270: 270 };
  return !!context && context.bootIdentity === display.bootIdentity && context.screenID === identity?.displayID
    && context.screenUUID === identity?.uniqueID
    && context.logicalWidth === Number(display.panel.boundsWidth) / Number(display.panel.pointScale)
    && context.logicalHeight === Number(display.panel.boundsHeight) / Number(display.panel.pointScale)
    && context.nativePixelWidth === display.panel.nativePixelWidth
    && context.nativePixelHeight === display.panel.nativePixelHeight && context.scale === display.panel.pointScale
    && context.rotationDegrees === rotations[String(display.panel.currentOrientation)];
}

export async function dispatchInputOnce(options: {
  udid: string;
  args: readonly string[];
  stopPath: string;
  boundary: InputBoundary;
  expectedEffect?: InputExpectation;
}): Promise<InputResult> {
  const { udid, stopPath, boundary, expectedEffect } = options;
  const args = [...options.args], command = args[0] as InputCommand;
  assertSingleInputArgs(args, udid);
  const stop: InputStopRecord = { schema: "codecast.sim.input-stop", version: 1, id: randomUUID(),
    udid, command, createdAt: new Date().toISOString(), state: "dispatch_started" };
  ensurePrivateInputDirectory(path.dirname(stopPath));
  const original = encoded(stop);
  writeInputEvidenceFile(stopPath, original); // Exclusive + fsync BEFORE even attempting dispatch.
  const receiptDir = `${stopPath}.receipts`;
  const result: InputResult = { classification: { status: "unknown", reason: "Dispatch did not return a result" },
    inputReplayed: false, effectObserved: false, stopped: true,
    receiptPath: path.join(receiptDir, `${stop.id}.json`), observations: [], observationErrors: [] };
  if (expectedEffect) {
    try { result.before = await observe(boundary, udid); } catch (error) { result.observationErrors.push(errorText(error)); }
  }
  try {
    result.run = await boundary.dispatch(args); // The ONLY input call. Never retry it.
    result.parsed = parseAxeOutput(result.run);
    result.classification = classifyAxeInput(result.run);
    if (result.parsed && result.parsed.command !== command)
      result.classification = { status: "unknown", reason: "AXe result names a different input command" };
  } catch (error) { result.classification = { status: "unknown", reason: errorText(error) }; }
  result.dispatchClassification = { ...result.classification };

  if (result.classification.status === "observation_unavailable") {
    let previous: { observation: InputObservation; effect: unknown } | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await bounded(() => boundary.settle(150));
        const observation = await observe(boundary, udid);
        result.observations.push(observation);
        const before = result.before;
        if (!before || !expectedEffect || !sameDisplay(before.display, observation.display)
          || observation.display.startedUptime <= before.display.finishedUptime
          || !receiptMatches(result.parsed?.receipt, observation.display)) { previous = undefined; continue; }
        const evidence = effect(expectedEffect, before, observation);
        if (evidence !== undefined && previous && same(evidence, previous.effect)
          && sameDisplay(previous.observation.display, observation.display)
          && observation.display.startedUptime > previous.observation.display.finishedUptime) {
          result.classification = { status: "delivered", reason: "Two fresh reads prove the intended effect after released input" };
          result.effectObserved = true;
          break;
        }
        previous = evidence === undefined ? undefined : { observation, effect: evidence };
      } catch (error) { previous = undefined; result.observationErrors.push(errorText(error)); }
    }
  }
  result.stopped = !["delivered", "no_input"].includes(result.classification.status);
  ensurePrivateInputDirectory(receiptDir);
  writeInputEvidenceFile(result.receiptPath, encoded(result)); // Save evidence before removing the stop.
  if (readRegular(stopPath) !== original) throw new Error("Input stop changed during dispatch; preserve it for recovery");
  if (result.stopped) {
    const next = `${stopPath}.${stop.id}.tmp`;
    const summary: InputStopResult = {
      classification: { ...result.classification, reason: result.classification.reason.slice(0, 2048) },
      dispatchClassification: result.dispatchClassification
        ? { ...result.dispatchClassification, reason: result.dispatchClassification.reason.slice(0, 2048) } : undefined,
      inputReplayed: false, effectObserved: result.effectObserved, stopped: true, receiptPath: result.receiptPath,
    };
    writeInputEvidenceFile(next, encoded({ ...stop, state: "stopped", result: summary }));
    fs.renameSync(next, stopPath);
    syncInputDirectory(path.dirname(stopPath));
  } else { removeInputStopIfUnchanged(stopPath, original); }
  return result;
}
