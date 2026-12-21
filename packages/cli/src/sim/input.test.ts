import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { strictStub } from "../test-helpers/strictStub.js";
import type { RunResult } from "./simctl.js";
import {
  classifyAxeInput, dispatchInputOnce, ensurePrivateInputDirectory, INPUT_COMMANDS, parseAxeOutput, parseInputDisplay, readInputStop,
  type InputBoundary, type InputExpectation,
} from "./input.js";

// Synthetic fixtures follow the pinned AXe 2.3 wire schema, never user screens.
const UDID = "11111111-1111-4111-8111-111111111111";
const SCREEN = "22222222-2222-4222-8222-222222222222";
const panel = {
  identity: { displayID: 1, uniqueID: SCREEN }, nativePixelWidth: 600, nativePixelHeight: 1200,
  pointScale: 2, boundsWidth: 600, boundsHeight: 1200, boundsOriginX: 0, boundsOriginY: 0, currentOrientation: "rot0",
};
const context = {
  bootIdentity: "12:34:56", screenID: 1, screenUUID: SCREEN, nativePixelWidth: 600, nativePixelHeight: 1200,
  logicalWidth: 300, logicalHeight: 600, scale: 2, rotationDegrees: 0,
};
const staleError = 'interrupted(reason: FBSimulatorControl.FBSimulatorHIDInterruption.observationUnavailable("Native observation feed is stale or not initialized; staleSources=display; nowUptime=100; maximumAgeSeconds=1.0"), cleanup: FBSimulatorControl.FBSimulatorHIDCleanupOutcome.notNeeded)';
function receipt(overrides: Record<string, unknown> = {}) {
  return { version: 96, requestID: "33333333-3333-4333-8333-333333333333", brokerID: "44444444-4444-4444-8444-444444444444",
    outcome: "enqueuedAndDrained", enqueuedEventCount: 2, cleanup: "notNeeded", context, ...overrides };
}
function output(options: { command?: string; code?: string; result?: unknown; status?: number | null; didError?: boolean } = {}): RunResult {
  const didError = options.didError ?? !!options.code, status = options.status === undefined ? didError ? 1 : 0 : options.status;
  return { ok: status === 0, status, stderr: "", stdout: JSON.stringify({
    schema: "axe.output.command-result", schemaVersion: "1", command: options.command ?? "tap", didError,
    data: options.result === null ? {} : { result: options.result ?? receipt() }, nextSteps: [],
    ...(options.code ? { error: { code: options.code, message: "Synthetic diagnostic" } } : {}),
  }) };
}
function interrupted(overrides: Record<string, unknown> = {}, command = "tap"): RunResult {
  return output({ command, code: "inputFailed", result: receipt({ outcome: "failedNoReplay", error: staleError, ...overrides }) });
}
// AXe 2.3.0 (92bf8309), SelectedKeyboardOperation.swift:78 and
// AgentModeNativeOperation.swift:106: the zero-event, no-cleanup failure receipt.
// Source-derived wire fixture, not a captured simulator interaction.
function keyboardBeforeInput(command = "type", overrides: Record<string, unknown> = {}): RunResult {
  return output({ command, code: "inputFailed", result: receipt({
    outcome: "failedBeforeInput", enqueuedEventCount: 0, cleanup: "notNeeded",
    error: "AXe's check before input failed, so nothing was sent.", ...overrides,
  }) });
}
function display(time: number, overrides: Record<string, unknown> = {}) {
  return { requestedSimulatorUDID: UDID, bootIdentity: context.bootIdentity, activePanel: panel, panels: [panel],
    readInterval: { startedUptime: time, finishedUptime: time + 0.1 }, ...overrides };
}
function node(label: string, extra: Record<string, unknown> = {}) {
  return { type: "Button", AXLabel: label, AXUniqueId: label, frame: { x: 10, y: 20, width: 60, height: 30 }, ...extra };
}
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-sim-input-test-")); roots.push(dir);
  return { dir, stopPath: path.join(dir, "input-stop.json") };
}
function harness(options: {
  run?: RunResult; ui?: unknown[]; displayAt?: (time: number) => unknown; onDispatch?: (args: readonly string[]) => RunResult | Promise<RunResult>;
} = {}) {
  let displays = 0, reads = 0, dispatched = 0, settles = 0;
  const calls: string[] = [], argsSeen: string[][] = [];
  const ui = options.ui ?? [[node("Before")], [node("After")], [node("After")], [node("After")]];
  const boundary = strictStub<InputBoundary>("input boundary", {
    dispatch(args) {
      calls.push("dispatch"); dispatched++; argsSeen.push(structuredClone([...args]));
      return options.onDispatch ? options.onDispatch(args) : options.run ?? interrupted();
    },
    readDisplay(udid) {
      expect(udid).toBe(UDID); calls.push("display"); displays++;
      return structuredClone(options.displayAt?.(displays) ?? display(displays));
    },
    readUi(udid) {
      expect(udid).toBe(UDID); calls.push("ui");
      if (reads >= ui.length) throw new Error("Unexpected extra UI read");
      return structuredClone(ui[reads++]);
    },
    settle(ms) { expect(ms).toBeGreaterThan(0); expect(ms).toBeLessThanOrEqual(500); calls.push("settle"); settles++; },
  });
  return { boundary, calls, argsSeen, counts: () => ({ displays, reads, dispatched, settles }) };
}
const labelEffect: InputExpectation = { kind: "label", label: "After" };
const completeTouch = ["touch", "-x", "10", "-y", "20", "--down", "--up", "--udid", UDID];
const commandArgs = (command: string) => command === "touch" ? [...completeTouch] : [command];

describe("complete touch and receipt-preserving tap arguments", () => {
  test.each([
    completeTouch,
    [...completeTouch, "--delay", "0"],
    [...completeTouch, "--delay", "0.75"],
    [...completeTouch, "--delay", "10"],
    ["touch", "--udid", UDID, "--up", "-y", "0", "--delay", "1e-2", "--down", "-x", "10.5"],
  ].map((args) => [args] as const))("complete touch dispatches exactly once with durable evidence: %j", async (args) => {
    const { stopPath } = temp();
    const h = harness({ onDispatch(actual) {
      expect(actual).toEqual(args);
      expect(readInputStop(stopPath)?.command).toBe("touch");
      expect(readInputStop(stopPath)?.state).toBe("dispatch_started");
      return output({ command: "touch" });
    } });
    const result = await dispatchInputOnce({ udid: UDID, args, stopPath, boundary: h.boundary });
    expect(h.counts().dispatched).toBe(1);
    expect(result.classification.status).toBe("delivered");
    expect(result.inputReplayed).toBe(false);
    expect(result.stopped).toBe(false);
    expect(readInputStop(stopPath)).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(result.receiptPath, "utf8"))).toEqual(result);
  });

  test.each([
    // Missing coordinates, release, press, or the exact held target.
    ["touch"], completeTouch.filter((arg) => arg !== "--down"), completeTouch.filter((arg) => arg !== "--up"),
    ["touch", "-y", "20", "--down", "--up", "--udid", UDID],
    ["touch", "-x", "10", "--down", "--up", "--udid", UDID],
    completeTouch.slice(0, -2), [...completeTouch.slice(0, -1), "other-device"],
    // Duplicated flags, including a second identical value, are never accepted.
    ...[["-x", "10"], ["-y", "20"], ["--down"], ["--up"], ["--udid", UDID],
      ["--delay", "1", "--delay", "1"]].map((extra) => [...completeTouch, ...extra]),
    // Complete touch has no retained-contact, targeting, replay, or output modes.
    ...[["--contact-token", SCREEN], ["--input-mode", "selected"], ["--agent"], ["--ref", "node"],
      ["--device-set", "/synthetic"], ["--verbose"], ["--output", "json"], ["--unknown"],
      ["extra"], ["--"], ["--down=true"], ["--delay=1"], ["--udid=" + UDID]]
      .map((extra) => [...completeTouch, ...extra]),
    ...["-1", "NaN", "Infinity", "1e309", "", " ", "12pixels"]
      .flatMap((value) => [
        ["touch", "-x", value, "-y", "20", "--down", "--up", "--udid", UDID],
        ["touch", "-x", "10", "-y", value, "--down", "--up", "--udid", UDID],
      ]),
    ...["-0.1", "10.01", "NaN", "Infinity", "", " ", "1second"]
      .map((value) => [...completeTouch, "--delay", value]),
    [...completeTouch, "--delay"],
  ].map((args) => [args] as const))("incomplete or extended touch is rejected before stop and dispatch: %j", async (args) => {
    const { dir, stopPath } = temp(), h = harness({ run: output({ command: "touch" }) });
    await expect(dispatchInputOnce({ udid: UDID, args, stopPath, boundary: h.boundary })).rejects.toThrow();
    expect(h.counts().dispatched).toBe(0);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test.each(["--hold", "--count", "--touches"].flatMap((flag) => [[flag, "1"], [`${flag}=1`]])
    .map((options) => [options] as const))("tap options losing the verbose receipt are refused before input: %j", async (options) => {
      const { dir, stopPath } = temp(), h = harness({ run: output() });
      await expect(dispatchInputOnce({ udid: UDID, args: ["tap", "-x", "10", "-y", "20", ...options],
        stopPath, boundary: h.boundary })).rejects.toThrow("cast sim tap --hold");
      expect(h.counts().dispatched).toBe(0);
      expect(fs.readdirSync(dir)).toEqual([]);
    });
});

describe("durable private input directories", () => {
  test("real fsync calls persist each ancestor and the stop before input is dispatched", async () => {
    const { dir } = temp();
    const first = path.join(dir, "first"), second = path.join(first, "second"), stopPath = path.join(second, "stop.json");
    const receiptDir = `${stopPath}.receipts`, events: string[] = [];
    const named = [[dir, "root"], [first, "first"], [second, "second"], [stopPath, "stop"], [receiptDir, "receipts"]] as const;
    const originalSync = fs.fsyncSync;
    const sync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      const info = fs.fstatSync(fd);
      let name = info.isFile() ? "receipt-file" : "outside-root";
      for (const [file, label] of named) {
        try {
          const st = fs.lstatSync(file);
          if (st.dev === info.dev && st.ino === info.ino) { name = label; break; }
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      originalSync(fd); events.push(`sync:${name}`);
    });
    try {
      const boundary = strictStub<InputBoundary>("durable dispatch", { dispatch() {
        events.push("dispatch"); return output();
      } });
      await dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary });
    } finally { sync.mockRestore(); }
    const firstSynced = events.indexOf("sync:first");
    expect(events.slice(firstSynced, firstSynced + 6)).toEqual([
      "sync:first", "sync:root", "sync:second", "sync:first", "sync:stop", "sync:second",
    ]);
    expect(events[firstSynced + 6]).toBe("dispatch");
    const receiptSynced = events.indexOf("sync:receipts");
    expect(events.slice(receiptSynced, receiptSynced + 4)).toEqual([
      "sync:receipts", "sync:second", "sync:receipt-file", "sync:receipts",
    ]);
    for (const directory of [first, second, receiptDir])
      expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
  });

  test("a failed parent fsync prevents dispatch; retry reflushes an existing entry", async () => {
    const { dir } = temp(), child = path.join(dir, "private"), stopPath = path.join(child, "stop.json");
    const originalSync = fs.fsyncSync, parent = fs.statSync(dir);
    let failed = false;
    const sync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      const info = fs.fstatSync(fd);
      if (fs.existsSync(child) && info.dev === parent.dev && info.ino === parent.ino) {
        failed = true; throw new Error("parent directory fsync failed");
      }
      originalSync(fd);
    });
    try {
      await expect(dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath,
        boundary: strictStub<InputBoundary>("never dispatch without durable directory") })).rejects.toThrow("fsync failed");
    } finally { sync.mockRestore(); }
    expect(failed).toBe(true); expect(fs.existsSync(stopPath)).toBe(false);
    let parentFlushed = false;
    const retry = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      originalSync(fd);
      const info = fs.fstatSync(fd);
      if (info.dev === parent.dev && info.ino === parent.ino) parentFlushed = true;
    });
    try { ensurePrivateInputDirectory(child); } finally { retry.mockRestore(); }
    expect(parentFlushed).toBe(true);
  });

  test("receipt directory parent fsync failure cannot clear a dispatched stop", async () => {
    const { dir, stopPath } = temp(), receiptDir = `${stopPath}.receipts`, parent = fs.statSync(dir);
    const originalSync = fs.fsyncSync, h = harness({ run: output() });
    const sync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      const info = fs.fstatSync(fd);
      if (fs.existsSync(receiptDir) && info.dev === parent.dev && info.ino === parent.ino)
        throw new Error("receipt directory link is not durable");
      originalSync(fd);
    });
    try {
      await expect(dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary: h.boundary })).rejects.toThrow("not durable");
    } finally { sync.mockRestore(); }
    expect(h.counts().dispatched).toBe(1);
    expect(readInputStop(stopPath)?.state).toBe("dispatch_started");
  });

  test("rejects existing public, symlink and non-directory destinations without changing them", () => {
    const { dir } = temp(), publicDir = path.join(dir, "public"), alias = path.join(dir, "alias"), file = path.join(dir, "file");
    fs.mkdirSync(publicDir, { mode: 0o755 }); fs.chmodSync(publicDir, 0o755);
    fs.symlinkSync(publicDir, alias); fs.writeFileSync(file, "unchanged");
    for (const destination of [publicDir, alias, path.join(alias, "child"), file])
      expect(() => ensurePrivateInputDirectory(destination)).toThrow();
    expect(fs.statSync(publicDir).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(file, "utf8")).toBe("unchanged");
    expect(fs.existsSync(path.join(publicDir, "child"))).toBe(false);
  });

  test("rejects a private directory when its filesystem owner differs from the caller", () => {
    const { dir } = temp(), owner = fs.statSync(dir).uid;
    const identity = spyOn(process, "getuid").mockReturnValue(owner + 1);
    try { expect(() => ensurePrivateInputDirectory(dir)).toThrow("owned directory"); }
    finally { identity.mockRestore(); }
    expect(fs.statSync(dir).uid).toBe(owner);
  });
});

describe("AXe structured input classification", () => {
  test("preserves the verbose receipt and original structured envelope", () => {
    const run = interrupted();
    expect(parseAxeOutput(run)?.receipt).toEqual(receipt({ outcome: "failedNoReplay", error: staleError }));
    expect(parseAxeOutput(run)?.envelope).toEqual(JSON.parse(run.stdout));
    expect(classifyAxeInput(run).status).toBe("observation_unavailable");
  });

  test("a contradictory success envelope carrying an error is unknown", () => {
    const run = output({ code: "inputFailed", didError: false });
    expect(classifyAxeInput(run).status).toBe("unknown");
  });

  test.each(INPUT_COMMANDS)("accepts a completed %s transport, without claiming an app outcome", (command) => {
    expect(classifyAxeInput(output({ command })).status).toBe("delivered");
  });

  test.each([
    ["parse-invalidArguments", output({ code: "invalidArguments", result: null }), "no_input"],
    ["rejected before input", output({ code: "rejectedBeforeInput", result: receipt({ enqueuedEventCount: 0, outcome: "rejectedBeforeInput" }) }), "no_input"],
    ["invalidArguments after events", output({ code: "invalidArguments", result: receipt({ outcome: "failedNoReplay" }) }), "unknown"],
    ["null process status", output({ code: "invalidArguments", result: null, status: null }), "unknown"],
    ["outer nothing-sent quarantine with actual partial input", output({ code: "quarantined", result: receipt({ outcome: "failedNoReplay", enqueuedEventCount: 66, cleanup: "uncertain", error: staleError, quarantine: { persisted: true, recordPath: "/synthetic/quarantine.json" } }) }), "cleanup_uncertain"],
    ["successful exit with uncertain cleanup", output({ result: receipt({ cleanup: "uncertain" }) }), "cleanup_uncertain"],
    ["forced release of partial input", interrupted({ cleanup: "releaseEnqueuedAndDrained" }), "cleanup_uncertain"],
    ["held token", interrupted({ token: "55555555-5555-4555-8555-555555555555" }), "cleanup_uncertain"],
    ["retained input", output({ result: receipt({ outcome: "retained" }) }), "cleanup_uncertain"],
    ["moved held input", output({ result: receipt({ outcome: "moved" }) }), "cleanup_uncertain"],
    ["quarantine with no events", output({ code: "quarantined", result: receipt({ enqueuedEventCount: 0, outcome: "rejectedBeforeInput", quarantine: { persisted: true } }) }), "quarantined"],
    ["unknown cleanup spelling", interrupted({ cleanup: "released" }), "cleanup_uncertain"],
    ["missing cleanup", interrupted({ cleanup: undefined }), "unknown"],
    ["negative event count", interrupted({ enqueuedEventCount: -1 }), "unknown"],
    ["other stale source", interrupted({ error: staleError.replace("staleSources=display", "staleSources=motion,display") }), "unknown"],
    ["stale display but no sent events", interrupted({ enqueuedEventCount: 0 }), "unknown"],
    ["summary without verbose proof", output({ result: { outcome: "completed" } }), "unknown"],
    ["zero-exit error envelope", output({ code: "inputFailed", status: 0, result: receipt({ outcome: "failedNoReplay", error: staleError }) }), "unknown"],
    ["transport error despite successful receipt", { ...output(), ok: false, status: null }, "unknown"],
  ] as const)("%s is classified conservatively", (_name, run, status) => {
    expect(classifyAxeInput(run).status).toBe(status);
  });

  test.each(["", "not JSON", "null", "[]", '{"schema":"axe.output.command-result","schemaVersion":1,"didError":false}'])(
    "malformed stdout is unknown (%s)", (stdout) => {
      expect(classifyAxeInput({ ok: true, status: 0, stdout, stderr: "" }).status).toBe("unknown");
    });
});

describe("durable single dispatch using a real filesystem", () => {
  test.each(["type", "key", "key-sequence", "key-combo"])(
    "AXe keyboard failure before %s input leaves evidence but no reboot latch", async (command) => {
      const { stopPath } = temp(), h = harness({ run: keyboardBeforeInput(command) });
      const result = await dispatchInputOnce({ udid: UDID, args: [command], stopPath, boundary: h.boundary });
      expect(result.classification.status).toBe("no_input");
      expect(result.stopped).toBe(false);
      expect(result.inputReplayed).toBe(false);
      expect(result.effectObserved).toBe(false);
      expect(readInputStop(stopPath)).toBeUndefined();
      expect(h.counts()).toEqual({ dispatched: 1, displays: 0, reads: 0, settles: 0 });
      expect(JSON.parse(fs.readFileSync(result.receiptPath, "utf8"))).toEqual(result);
    });

  test.each([
    { enqueuedEventCount: 1 }, { cleanup: "uncertain" }, { cleanup: "releaseEnqueuedAndDrained" },
    { cleanup: undefined }, { quarantine: { persisted: true } }, { token: SCREEN },
    { enqueuedEventCount: undefined }, { outcome: "failedNoReplay" },
  ])("contradictory failedBeforeInput receipt retains its stop: %j", async (override) => {
    const { stopPath } = temp(), h = harness({ run: keyboardBeforeInput("type", override) });
    const result = await dispatchInputOnce({ udid: UDID, args: ["type"], stopPath, boundary: h.boundary });
    expect(result.classification.status).not.toBe("no_input");
    expect(result.stopped).toBe(true);
    expect(readInputStop(stopPath)).toBeDefined();
    expect(h.counts().dispatched).toBe(1);
  });

  test.each([
    ["touch", "--down"], ["swipe", "--until-label", "Next"], ["gesture", "--max-swipes=3"],
    ["tap", "--agent"], ["tap", "--input-mode=selected"], ["tap", "--output", "text"],
    ["tap", "--udid", "other-device"], ["tap", "--udid=other-device"], ["tap", "--device-set", "/other"],
  ].map((args) => [args] as const))("rejects bypass or replay arguments before dispatch: %j", async (args) => {
    const { stopPath } = temp();
    await expect(dispatchInputOnce({ udid: UDID, args, stopPath, boundary: strictStub<InputBoundary>("no input") })).rejects.toThrow();
    expect(fs.existsSync(stopPath)).toBe(false);
  });

  test.each(INPUT_COMMANDS)("%s persists a stop before dispatch and a receipt before clearing it", async (command) => {
    const { stopPath } = temp(), args = commandArgs(command);
    const boundary = strictStub<InputBoundary>("completed input", { dispatch(args) {
      expect(args).toEqual(commandArgs(command));
      const stop = readInputStop(stopPath)!;
      expect(stop.state).toBe("dispatch_started"); expect(stop.command).toBe(command); expect(stop.udid).toBe(UDID);
      expect(fs.statSync(stopPath).mode & 0o777).toBe(0o600);
      return output({ command });
    } });
    const result = await dispatchInputOnce({ udid: UDID, args, stopPath, boundary });
    expect(result.stopped).toBe(false); expect(result.effectObserved).toBe(false); expect(result.inputReplayed).toBe(false);
    expect(readInputStop(stopPath)).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(result.receiptPath, "utf8"))).toEqual(result);
  });

  test("parse-invalidArguments leaves a no-input receipt and permits the next command", async () => {
    const { stopPath } = temp();
    const h = harness({ run: output({ code: "invalidArguments", result: null }) });
    const result = await dispatchInputOnce({ udid: UDID, args: ["tap", "--bad-option"], stopPath, boundary: h.boundary });
    expect(result.classification.status).toBe("no_input"); expect(result.stopped).toBe(false);
    expect(readInputStop(stopPath)).toBeUndefined();
    const next = harness({ run: output() });
    await dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary: next.boundary });
    expect(h.counts().dispatched).toBe(1); expect(next.counts().dispatched).toBe(1);
  });

  test("transport exception is durable and the next invocation never replays it", async () => {
    const { stopPath } = temp();
    const h = harness({ onDispatch() { throw new Error("transport lost after sending"); } });
    const result = await dispatchInputOnce({ udid: UDID, args: ["type", "synthetic text"], stopPath, boundary: h.boundary });
    expect(result.classification.status).toBe("unknown"); expect(result.stopped).toBe(true);
    expect(readInputStop(stopPath)?.result?.classification).toEqual(result.classification);
    expect(readInputStop(stopPath)?.result?.receiptPath).toBe(result.receiptPath);
    expect(JSON.parse(fs.readFileSync(result.receiptPath, "utf8"))).toEqual(result);
    await expect(dispatchInputOnce({ udid: UDID, args: ["type", "synthetic text"], stopPath, boundary: h.boundary })).rejects.toThrow();
    expect(h.counts().dispatched).toBe(1);
    expect(fs.readFileSync(stopPath, "utf8")).not.toContain("synthetic text");
  });

  test("exclusive stop blocks simultaneous calls while the first dispatch is in flight", async () => {
    const { stopPath } = temp();
    let finish!: (result: RunResult) => void;
    const pending = new Promise<RunResult>((resolve) => { finish = resolve; });
    const h = harness({ onDispatch: () => pending });
    const first = dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary: h.boundary });
    await expect(dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary: h.boundary })).rejects.toThrow();
    finish(output());
    await first;
    expect(h.counts().dispatched).toBe(1);
  });

  test("receipt write failure leaves the pre-dispatch stop intact", async () => {
    const { stopPath } = temp();
    fs.writeFileSync(`${stopPath}.receipts`, "block receipt directory");
    const h = harness({ run: output() });
    await expect(dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary: h.boundary })).rejects.toThrow();
    expect(readInputStop(stopPath)?.state).toBe("dispatch_started");
    expect(h.counts().dispatched).toBe(1);
  });

  test("large UI evidence lives in the receipt and cannot exceed recovery's stop-file limit", async () => {
    const { stopPath } = temp();
    const ui = Array.from({ length: 400 }, (_, i) => node(`Synthetic ${i}`, { AXValue: "x".repeat(256) }));
    const h = harness({ ui: [ui, ui, ui, ui] });
    const result = await dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary: h.boundary, expectedEffect: labelEffect });
    expect(result.stopped).toBe(true);
    expect(fs.statSync(stopPath).size).toBeLessThan(8 * 1024);
    expect(fs.statSync(result.receiptPath).size).toBeGreaterThan(256 * 1024);
    const persisted = JSON.parse(fs.readFileSync(result.receiptPath, "utf8"));
    expect(persisted.before.ui).toHaveLength(400);
    expect(persisted.observations).toHaveLength(3);
    expect(readInputStop(stopPath)?.result?.receiptPath).toBe(result.receiptPath);
  });

  test("does not clear a stop replaced by another owner", async () => {
    const { stopPath } = temp();
    const h = harness({ onDispatch() {
      const other = { ...readInputStop(stopPath)!, id: "replacement-owner" };
      fs.writeFileSync(stopPath, JSON.stringify(other)); return output();
    } });
    await expect(dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary: h.boundary })).rejects.toThrow("changed");
    expect(readInputStop(stopPath)?.id).toBe("replacement-owner");
  });

  test("malformed and symlink stops fail closed without dispatch", async () => {
    const { dir, stopPath } = temp();
    fs.writeFileSync(stopPath, "{broken");
    expect(() => readInputStop(stopPath)).toThrow();
    const boundary = strictStub<InputBoundary>("no dispatch");
    await expect(dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary })).rejects.toThrow();
    fs.unlinkSync(stopPath);
    const other = path.join(dir, "other"); fs.writeFileSync(other, "keep");
    fs.symlinkSync(other, stopPath);
    expect(() => readInputStop(stopPath)).toThrow();
    await expect(dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary })).rejects.toThrow();
    expect(fs.readFileSync(other, "utf8")).toBe("keep");
  });

  test("legacy quarantine recovery can hold a stop without inventing an input command", async () => {
    const { stopPath } = temp();
    fs.writeFileSync(stopPath, JSON.stringify({ schema: "codecast.sim.input-stop", version: 1, id: "legacy-quarantine",
      udid: UDID, command: "recovery", createdAt: new Date().toISOString(), state: "dispatch_started" }));
    expect(readInputStop(stopPath)?.command).toBe("recovery");
    await expect(dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath,
      boundary: strictStub<InputBoundary>("no dispatch during recovery") })).rejects.toThrow();
    expect(INPUT_COMMANDS).not.toContain("recovery");
  });

  test("mismatched command result remains stopped", async () => {
    const { stopPath } = temp(), h = harness({ run: output({ command: "button" }) });
    const result = await dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary: h.boundary });
    expect(result.classification.status).toBe("unknown"); expect(result.stopped).toBe(true);
  });
});

describe("bounded read-only intended-effect verification", () => {
  test.each(INPUT_COMMANDS)("%s can recover a stale display result without replay or manual acknowledgement", async (command) => {
    const { stopPath } = temp(), h = harness({ run: interrupted({}, command) });
    const result = await dispatchInputOnce({ udid: UDID, args: commandArgs(command), stopPath, boundary: h.boundary, expectedEffect: labelEffect });
    expect(result.classification.status).toBe("delivered"); expect(result.effectObserved).toBe(true);
    expect(result.stopped).toBe(false); expect(readInputStop(stopPath)).toBeUndefined();
    expect(result.run?.ok).toBe(false); // Original AXe failure is retained.
    expect(result.dispatchClassification?.status).toBe("observation_unavailable");
    expect(h.counts()).toEqual({ dispatched: 1, displays: 6, reads: 3, settles: 2 });
    expect(h.calls).toEqual(["display", "ui", "display", "dispatch",
      "settle", "display", "ui", "display", "settle", "display", "ui", "display"]);
    expect(result.observations).toHaveLength(2);
  });

  test("type verifies the exact value of one stable field", async () => {
    const { stopPath } = temp();
    const field = (value: string) => node("Message", { type: "TextField", AXUniqueId: "composer", AXValue: value });
    const h = harness({ run: interrupted({}, "type"), ui: [[field("Hello")], [field("Hello world")], [field("Hello world")]] });
    const result = await dispatchInputOnce({ udid: UDID, args: ["type", " world"], stopPath, boundary: h.boundary,
      expectedEffect: { kind: "value", id: "composer", value: "Hello world" } });
    expect(result.effectObserved).toBe(true); expect(h.counts().dispatched).toBe(1);
  });

  test("stdin typing keeps option-like text out of argument validation and the stop record", async () => {
    const { stopPath } = temp();
    const payload = "--udid=other --until-label After";
    let written = "";
    const boundary = strictStub<InputBoundary>("stdin transport", { dispatch(args) {
      expect(args).toEqual(["type", "--stdin", "--udid", UDID]);
      expect(fs.readFileSync(stopPath, "utf8")).not.toContain(payload);
      // Production transport passes this captured body as run(..., {input}).
      written = payload;
      return output({ command: "type" });
    } });
    const result = await dispatchInputOnce({ udid: UDID, args: ["type", "--stdin", "--udid", UDID], stopPath, boundary });
    expect(written).toBe(payload); expect(result.stopped).toBe(false);
  });

  test.each(["Hello world ", " Hello world", "Hello world\n"])("does not trim text when proving its exact value: %j", async (value) => {
    const { stopPath } = temp();
    const field = (text: string) => node("Message", { type: "TextField", AXUniqueId: "composer", AXValue: text });
    const h = harness({ run: interrupted({}, "type"), ui: [[field("Hello")], [field(value)], [field(value)], [field(value)]] });
    const result = await dispatchInputOnce({ udid: UDID, args: ["type", " world"], stopPath, boundary: h.boundary,
      expectedEffect: { kind: "value", id: "composer", value: "Hello world" } });
    expect(result.stopped).toBe(true); expect(result.effectObserved).toBe(false);
  });

  test("swipe verifies stable movement of the requested node in the requested direction", async () => {
    const { stopPath } = temp();
    const item = (y: number) => node("Row", { frame: { x: 10, y, width: 60, height: 30 } });
    const h = harness({ run: interrupted({}, "swipe"), ui: [[item(200)], [item(100)], [item(100)]] });
    const result = await dispatchInputOnce({ udid: UDID, args: ["swipe"], stopPath, boundary: h.boundary,
      expectedEffect: { kind: "movement", id: "Row", axis: "y", direction: -1, minDistance: 80 } });
    expect(result.effectObserved).toBe(true);
  });

  test.each([
    ["arbitrary UI changes", [[node("Before")], [node("Unrelated")], [node("Another")], [node("Third")]]],
    ["effect already present before dispatch", [[node("After")], [node("After")], [node("After")], [node("After")]]],
    ["only one after read shows effect", [[node("Before")], [node("After")], [node("Missing")], [node("Missing")]]],
    ["label is only a substring", [[node("Before")], [node("Afterwards")], [node("Afterwards")], [node("Afterwards")]]],
    ["label is offscreen", [[node("Before")], [node("After", { frame: { x: 400, y: 20, width: 60, height: 30 } })], [node("After", { frame: { x: 400, y: 20, width: 60, height: 30 } })], [node("After")]]],
  ])("%s cannot establish delivery", async (_name, ui) => {
    const { stopPath } = temp(), h = harness({ ui: ui as unknown[] });
    const result = await dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary: h.boundary, expectedEffect: labelEffect });
    expect(result.stopped).toBe(true); expect(result.effectObserved).toBe(false);
    expect(h.counts().dispatched).toBe(1); expect(h.counts().settles).toBe(3);
  });

  test("without an expectation, bounded fresh reads remain evidence, never success", async () => {
    const { stopPath } = temp(), h = harness();
    const result = await dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary: h.boundary });
    expect(result.stopped).toBe(true); expect(result.effectObserved).toBe(false);
    expect(result.observations).toHaveLength(3); expect(h.counts().dispatched).toBe(1);
  });

  test.each([
    ["uncertain cleanup", { cleanup: "uncertain" }],
    ["forced release", { cleanup: "releaseEnqueuedAndDrained" }],
    ["held contact token", { token: "held" }],
    ["quarantine", { quarantine: { persisted: true, recordPath: "/synthetic/q.json" } }],
  ])("%s stays stopped even when the expected effect is visible", async (_name, overrides) => {
    const { stopPath } = temp(), h = harness({ run: interrupted(overrides) });
    const result = await dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary: h.boundary, expectedEffect: labelEffect });
    expect(result.stopped).toBe(true); expect(result.effectObserved).toBe(false);
    expect(h.counts()).toEqual({ displays: 2, reads: 1, dispatched: 1, settles: 0 });
  });

  test.each([
    ["different boot after input", (t: number) => display(t, t > 2 ? { bootIdentity: "99:88:77" } : {})],
    ["cached display read interval", (_t: number) => display(1)],
    ["wrong target", (t: number) => display(t, { requestedSimulatorUDID: "other-device" })],
    ["display changes around UI", (t: number) => display(t, t % 2 === 0 ? { bootIdentity: "99:88:77" } : {})],
  ])("%s prevents effect verification", async (_name, displayAt) => {
    const { stopPath } = temp(), h = harness({ displayAt });
    const result = await dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary: h.boundary, expectedEffect: labelEffect });
    expect(result.stopped).toBe(true); expect(result.effectObserved).toBe(false); expect(h.counts().dispatched).toBe(1);
  });

  test("receipt context must name the observed display", async () => {
    const { stopPath } = temp(), h = harness({ run: interrupted({ context: { ...context, screenID: 7 } }) });
    const result = await dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary: h.boundary, expectedEffect: labelEffect });
    expect(result.stopped).toBe(true); expect(result.effectObserved).toBe(false);
  });

  test.each([700, 900])("native 1125x2436 scale-3 bounds use points for an AX label at y=%i", async (y) => {
    const { stopPath } = temp();
    const native = { ...panel, nativePixelWidth: 1125, nativePixelHeight: 2436, boundsWidth: 1125, boundsHeight: 2436, pointScale: 3 };
    const selected = { ...context, logicalWidth: 375, logicalHeight: 812, nativePixelWidth: 1125, nativePixelHeight: 2436, scale: 3 };
    const after = [node("After", { frame: { x: 10, y, width: 60, height: 30 } })];
    const h = harness({ run: interrupted({ context: selected }), ui: [[node("Before")], after, after, after],
      displayAt: (t) => display(t, { activePanel: native, panels: [native] }) });
    const result = await dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary: h.boundary, expectedEffect: labelEffect });
    expect(result.effectObserved).toBe(y === 700); expect(result.stopped).toBe(y === 900);
  });

  test("partial type and unrelated field values do not verify text input", async () => {
    const { stopPath } = temp();
    const field = (value: string) => node("Message", { type: "TextField", AXUniqueId: "composer", AXValue: value });
    const h = harness({ run: interrupted({}, "type"), ui: [[field("Hello")], [field("Hello wor")], [field("Hello wor")], [field("Hello wor")]] });
    const result = await dispatchInputOnce({ udid: UDID, args: ["type", " world"], stopPath, boundary: h.boundary,
      expectedEffect: { kind: "value", id: "composer", value: "Hello world" } });
    expect(result.stopped).toBe(true);
  });

  test("wrong-direction or still-moving swipe effects are not accepted", async () => {
    const { stopPath } = temp();
    const item = (y: number) => node("Row", { frame: { x: 10, y, width: 60, height: 30 } });
    const h = harness({ run: interrupted({}, "swipe"), ui: [[item(200)], [item(300)], [item(100)], [item(50)]] });
    const result = await dispatchInputOnce({ udid: UDID, args: ["swipe"], stopPath, boundary: h.boundary,
      expectedEffect: { kind: "movement", id: "Row", axis: "y", direction: -1, minDistance: 80 } });
    expect(result.stopped).toBe(true);
  });

  test("failed reads consume the bounded budget without replay", async () => {
    const { stopPath } = temp(), h = harness({ displayAt() { throw new Error("read-only display unavailable"); } });
    const result = await dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary: h.boundary, expectedEffect: labelEffect });
    expect(result.stopped).toBe(true); expect(result.observationErrors).toHaveLength(4);
    expect(h.counts().settles).toBe(3); expect(h.counts().dispatched).toBe(1);
  });

  test("a read that never resolves times out and leaves input stopped", async () => {
    const { stopPath } = temp();
    let dispatches = 0, reads = 0;
    const boundary = strictStub<InputBoundary>("hung read", {
      dispatch() { dispatches++; return interrupted(); },
      readDisplay() {
        reads++;
        if (reads === 1) return new Promise(() => {});
        throw new Error("display still unavailable");
      },
      settle() {},
    });
    const result = await dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary });
    expect(result.stopped).toBe(true); expect(result.observationErrors[0]).toBe("Input observation timed out");
    expect(reads).toBe(3); expect(dispatches).toBe(1);
    expect(readInputStop(stopPath)?.state).toBe("stopped");
  }, 15_000);

  test("a failed first after-read can settle into two successful fresh reads", async () => {
    const { stopPath } = temp(), h = harness({ displayAt(time) {
      if (time === 3) throw new Error("display settling");
      return display(time);
    } });
    const result = await dispatchInputOnce({ udid: UDID, args: ["tap"], stopPath, boundary: h.boundary, expectedEffect: labelEffect });
    expect(result.effectObserved).toBe(true); expect(result.stopped).toBe(false);
    expect(result.observationErrors).toEqual(["display settling"]);
    expect(h.counts().settles).toBe(3); expect(h.counts().dispatched).toBe(1);
  });

  test("duplicate node identities cannot prove typed text", async () => {
    const { stopPath } = temp();
    const field = (value: string) => node("Message", { type: "TextField", AXUniqueId: "composer", AXValue: value });
    const pair = [field("Hello world"), field("Other value")];
    const h = harness({ run: interrupted({}, "type"), ui: [[field("Hello")], pair, pair, pair] });
    const result = await dispatchInputOnce({ udid: UDID, args: ["type", " world"], stopPath, boundary: h.boundary,
      expectedEffect: { kind: "value", id: "composer", value: "Hello world" } });
    expect(result.stopped).toBe(true);
  });
});

test("display parser accepts key reordering but rejects unsupported or malformed identities", () => {
  const reordered = Object.fromEntries(Object.entries(panel).reverse());
  expect(parseInputDisplay(display(1, { panels: [reordered] }), UDID).bootIdentity).toBe(context.bootIdentity);
  for (const overrides of [
    { panels: [panel, panel] }, { panels: [] }, { bootIdentity: "unknown" },
    { readInterval: { startedUptime: 3, finishedUptime: 2 } },
    { activePanel: { ...panel, pointScale: 0 } },
  ]) expect(() => parseInputDisplay(display(1, overrides), UDID)).toThrow();
});
