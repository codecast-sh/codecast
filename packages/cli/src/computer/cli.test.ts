/**
 * The verb group, driven the way an agent drives it: real argv through
 * commander, a fake client in place of the helper.
 *
 * Each test pins something the design decided and that a refactor could
 * silently undo — the flag-to-request mapping, the first word of the action
 * sentence, a screenshot that must never arrive as base64 in `--json`, a chord
 * that must be refused before it reaches the helper, and the rule that no verb
 * raises a window unless the agent asked.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Command } from "commander";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerComputerCommand } from "./cli.js";
import { normalizeActionResult } from "./client.js";
import { ComputerError } from "./errors.js";
import type { ComputerClientLike, ComputerPermissionApi } from "./run.js";
import type { ComputerActionResult, ComputerSnapshotResult } from "./types.js";

/** A 1x1 png, so the shot report has real bytes to measure and no downscale to do. */
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** What a helper does with a capture: writes it to the directory the request
 *  named (os.tmpdir() is the per-test TMPDIR) and answers with the path. */
function helperWrittenShot(): string {
  const dir = path.join(os.tmpdir(), "codecast-computer");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "snap-1-screenshot.png");
  fs.writeFileSync(file, Buffer.from(PNG, "base64"), { mode: 0o600 });
  return file;
}

function snapshotResult(opts: { shot?: boolean } = {}): ComputerSnapshotResult {
  return {
    snapshot: {
      id: "snap-1",
      app: { name: "TextEdit", bundleId: "com.apple.TextEdit", pid: 4413 },
      window: { id: 812, title: "Untitled", x: 220, y: 140, width: 900, height: 700 },
      coordinateSpace: "window",
      treeText: 'App=com.apple.TextEdit (pid 4413)\nWindow: "Untitled", App: TextEdit.\n\n0 window Untitled',
      elementCount: 61,
      focusedElementId: 12,
    },
    screenshot: opts.shot === false ? null : { path: helperWrittenShot(), format: "png", bytes: 68, width: 1800, height: 1400, scale: 2 },
    screenshotStatus: { state: "captured", metadata: { engine: "cgWindowList", windowId: 812 } },
  };
}

function actionResult(action: ComputerActionResult["action"]): ComputerActionResult {
  return { ...snapshotResult(), action };
}

type Call = { method: string; params: unknown };

class FakeClient implements ComputerClientLike {
  calls: Call[] = [];
  shutdowns = 0;
  constructor(private readonly answers: { result?: unknown; error?: ComputerError } = {}) {}
  private answer(method: string, params: unknown): Promise<never> | Promise<unknown> {
    this.calls.push({ method, params });
    if (this.answers.error) return Promise.reject(this.answers.error);
    return Promise.resolve(this.answers.result);
  }
  capabilities() {
    return this.answer("capabilities", {}) as Promise<never>;
  }
  listApps() {
    return this.answer("listApps", {}) as Promise<never>;
  }
  listWindows(params: unknown) {
    return this.answer("listWindows", params) as Promise<never>;
  }
  getAppState(params: unknown) {
    return this.answer("getAppState", params) as Promise<never>;
  }
  /** The real client fills a missing verification from the action path before
   *  the CLI ever sees the result (design 14.3), so the fake does too — a CLI
   *  that only read right against an unnormalized result would be wrong in
   *  production. */
  async action(method: string, params: unknown) {
    const result = (await this.answer(method, params)) as ComputerActionResult;
    return normalizeActionResult(result) as never;
  }
  shutdown() {
    this.shutdowns++;
  }
}

let out: string[] = [];
let err: string[] = [];
let tmp = "";
let prevTmpDir: string | undefined;
const realLog = console.log;
const realError = console.error;

beforeEach(() => {
  out = [];
  err = [];
  console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(" "));
  // Every screenshot path goes through os.tmpdir(), so pointing TMPDIR at a
  // fresh directory keeps the run off the machine's real one.
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cast-computer-cli-"));
  prevTmpDir = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
});

afterEach(() => {
  console.log = realLog;
  console.error = realError;
  if (prevTmpDir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = prevTmpDir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const stdout = () => out.join("\n");
const stderr = () => err.join("\n");

interface RunResult {
  client: FakeClient;
  exit: number | null;
  params: unknown;
  method: string | null;
  /** How many times a client was asked for — 0 proves a flag was refused
   *  before anything could launch a helper. */
  clientsCreated: number;
}

async function run(
  argv: string[],
  opts: {
    answers?: { result?: unknown; error?: ComputerError };
    stdin?: string;
    tty?: boolean;
    permissions?: () => Promise<ComputerPermissionApi>;
  } = {},
): Promise<RunResult> {
  const client = new FakeClient(opts.answers ?? { result: snapshotResult() });
  let clientsCreated = 0;
  let exit: number | null = null;
  let stdinLeft = opts.stdin ?? "";
  const program = new Command();
  program.exitOverride();
  registerComputerCommand(program, {
    createClient: () => {
      clientsCreated++;
      return client;
    },
    // A real stream: the body once, then nothing. A reader that answered the
    // same body every time hid a second read that came back empty.
    readStdin: () => {
      const body = stdinLeft;
      stdinLeft = "";
      return body;
    },
    stdinIsTty: () => opts.tty ?? false,
    permissions: opts.permissions,
    exit: ((code: number) => {
      exit = code;
      // Stop the verb the way process.exit would, without ending the runner.
      throw new Error(`__exit ${code}`);
    }) as never,
  });
  try {
    await program.parseAsync(["node", "cast", "computer", ...argv]);
  } catch (e) {
    if (!(e instanceof Error) || !e.message.startsWith("__exit")) throw e;
  }
  return { client, exit, clientsCreated, params: client.calls[0]?.params, method: client.calls[0]?.method ?? null };
}

describe("argv becomes exactly one helper request", () => {
  test("get-app-state carries the app, the window selector and the observation flags", async () => {
    const r = await run(["get-app-state", "--app", "com.apple.TextEdit", "--window-id", "812", "--no-screenshot", "--restore-window"]);
    expect(r.method).toBe("getAppState");
    expect(r.params).toEqual({ app: "com.apple.TextEdit", windowId: 812, noScreenshot: true, restoreWindow: true });
  });

  test("an ordinary snapshot asks for no raise and no skip, and names where the helper writes the picture", async () => {
    const r = await run(["get-app-state", "--app", "TextEdit"]);
    expect(r.params).toEqual({ app: "TextEdit", screenshotDir: path.join(tmp, "codecast-computer") });
  });

  test("--crop sends the region in window points", async () => {
    const r = await run(["get-app-state", "--app", "TextEdit", "--crop", "10, 20.5,300,40"]);
    expect(r.params).toEqual({
      app: "TextEdit",
      screenshotDir: path.join(tmp, "codecast-computer"),
      crop: { x: 10, y: 20.5, width: 300, height: 40 },
    });
  });

  test("--crop is refused when it is malformed or there is no screenshot to shape", async () => {
    for (const argv of [
      ["--crop", "10,20,300"],
      ["--crop", "10,20,0,40"],
      ["--crop", "a,b,c,d"],
      ["--crop", "0,0,10,10", "--no-screenshot"],
    ]) {
      const r = await run(["get-app-state", "--app", "A", ...argv]);
      expect(r.exit).toBe(1);
      expect(r.clientsCreated).toBe(0);
    }
  });

  test("click maps every flag mechanically, index route", async () => {
    const r = await run([
      "click", "--app", "pid:4413", "--element-index", "34", "--click-count", "2", "--mouse-button", "right", "--modifiers", "CmdOrCtrl+Shift",
    ]);
    expect(r.method).toBe("click");
    expect(r.params).toEqual({ app: "pid:4413", elementIndex: 34, clickCount: 2, mouseButton: "right", modifiers: "CmdOrCtrl+Shift", noScreenshot: true });
  });

  test("click by coordinate keeps both numbers and no element index", async () => {
    const r = await run(["click", "--app", "Slack", "--x", "120.5", "--y", "44", "--window-index", "1"]);
    expect(r.params).toEqual({ app: "Slack", windowIndex: 1, x: 120.5, y: 44, noScreenshot: true });
  });

  test("scroll, secondary action, keys and set-value each reach their own method", async () => {
    expect((await run(["scroll", "--app", "A", "--direction", "Down", "--element-index", "3", "--pages", "2"])).params).toEqual({
      app: "A", elementIndex: 3, direction: "down", pages: 2, noScreenshot: true,
    });
    expect((await run(["perform-secondary-action", "--app", "A", "--element-index", "3", "--action", "zoom the window"])).params).toEqual({
      app: "A", elementIndex: 3, action: "zoom the window", noScreenshot: true,
    });
    expect((await run(["press-key", "--app", "A", "--key", "Return"])).params).toEqual({ app: "A", key: "Return", noScreenshot: true });
    expect((await run(["hotkey", "--app", "A", "--key", "CmdOrCtrl+A"])).params).toEqual({ app: "A", key: "CmdOrCtrl+A", noScreenshot: true });
    expect((await run(["set-value", "--app", "A", "--element-index", "12", "--value", "hello"])).params).toEqual({
      app: "A", elementIndex: 12, value: "hello", noScreenshot: true,
    });
    expect((await run(["set-value", "--app", "A", "--element-index", "12", "--value", ""])).params).toEqual({
      app: "A", elementIndex: 12, value: "", noScreenshot: true,
    });
  });

  test("the connection is released even when the helper fails", async () => {
    const r = await run(["get-app-state", "--app", "A"], { answers: { error: new ComputerError("window_not_found", "no window") } });
    expect(r.client.shutdowns).toBe(1);
    expect(r.exit).toBe(1);
  });
});

describe("secrets arrive on stdin, never in argv", () => {
  test("--text-stdin reads the payload and strips the heredoc newline", async () => {
    const r = await run(["type-text", "--app", "A", "--text-stdin"], { stdin: "hunter2" });
    expect(r.params).toEqual({ app: "A", text: "hunter2", noScreenshot: true });
  });

  test("--value-stdin accepts an empty payload, because clearing a field is a real action", async () => {
    const r = await run(["set-value", "--app", "A", "--element-index", "2", "--value-stdin"], { stdin: "" });
    expect(r.params).toEqual({ app: "A", elementIndex: 2, value: "", noScreenshot: true });
  });

  test("a literal and a stdin flag together is a refusal, not a guess", async () => {
    const r = await run(["type-text", "--app", "A", "--text", "a", "--text-stdin"], { stdin: "b" });
    expect(r.method).toBeNull();
    expect(r.exit).toBe(1);
    expect(stderr()).toContain("use either --text or --text-stdin, not both");
  });

  test("a stdin payload with a terminal on stdin would hang, so it fails instead", async () => {
    const r = await run(["type-text", "--app", "A", "--text-stdin"], { tty: true });
    expect(stderr()).toContain("stdin is a terminal");
    expect(r.exit).toBe(1);
  });

  test("empty stdin has nothing to type", async () => {
    const r = await run(["type-text", "--app", "A", "--text-stdin"], { stdin: "" });
    expect(stderr()).toContain("received no input");
    expect(r.exit).toBe(1);
  });
});

describe("flags are validated before the helper is spawned", () => {
  const refuses = async (argv: string[], fragment: string) => {
    const r = await run(argv);
    expect(r.method).toBeNull();
    expect(r.exit).toBe(1);
    expect(stderr()).toContain(fragment);
  };

  test("press-key takes one key, and the literal + is one key", async () => {
    await refuses(["press-key", "--app", "A", "--key", "Cmd+A"], "press-key accepts one key only");
    expect((await run(["press-key", "--app", "A", "--key", "+"])).params).toEqual({ app: "A", key: "+", noScreenshot: true });
  });

  test("hotkey needs a modifier and exactly one key", async () => {
    await refuses(["hotkey", "--app", "A", "--key", "A"], "hotkey requires a modifier and one key");
    await refuses(["hotkey", "--app", "A", "--key", "Cmd+Shift"], "hotkey requires a modifier and one key");
    expect((await run(["hotkey", "--app", "A", "--key", "Cmd++"])).params).toEqual({ app: "A", key: "Cmd++", noScreenshot: true });
  });

  test("--modifiers takes modifiers only, at most four", async () => {
    await refuses(["click", "--app", "A", "--x", "1", "--y", "1", "--modifiers", "Cmd+A"], "modifiers accept modifier keys only");
    await refuses(
      ["click", "--app", "A", "--x", "1", "--y", "1", "--modifiers", "Cmd+Shift+Alt+Ctrl+Meta"],
      "modifiers accept modifier keys only",
    );
  });

  test("a target is either an index or a coordinate pair, never both and never half", async () => {
    await refuses(["click", "--app", "A", "--element-index", "1", "--x", "2", "--y", "3"], "not both");
    await refuses(["click", "--app", "A", "--x", "2"], "--x and --y together");
    await refuses(["click", "--app", "A"], "requires --element-index");
  });

  test("a window is selected by id or by index, never by both", async () => {
    await refuses(["get-app-state", "--app", "A", "--window-id", "1", "--window-index", "2"], "not both");
  });

  test("numbers are bounded before any conversion", async () => {
    await refuses(["click", "--app", "A", "--element-index", "1e300"], "must be an integer");
    await refuses(["click", "--app", "A", "--element-index", "-1"], "must be an integer");
    await refuses(["click", "--app", "A", "--element-index", "1", "--click-count", "9"], "must be an integer between 1 and 3");
    await refuses(["scroll", "--app", "A", "--direction", "sideways", "--element-index", "1"], "--direction must be one of");
  });

  test("a refused flag never reaches for a client, so it cannot launch a helper", async () => {
    expect((await run(["click", "--app", "A", "--element-index", "-1"])).clientsCreated).toBe(0);
    expect((await run(["get-app-state", "--app", "A"])).clientsCreated).toBe(1);
  });

  test("a validation failure with --json still answers in the flat envelope", async () => {
    const r = await run(["press-key", "--app", "A", "--key", "Cmd+A", "--json"]);
    expect(r.exit).toBe(1);
    const envelope = JSON.parse(stdout());
    expect(envelope.ok).toBe(false);
    expect(envelope.code).toBe("invalid_argument");
    expect(envelope.recovery[0]).toContain("Fix the flags");
  });
});

describe("human output", () => {
  test("a snapshot leads with the window, the counts and how pixels map to coordinates", async () => {
    await run(["get-app-state", "--app", "com.apple.TextEdit"]);
    const text = stdout();
    expect(text).toContain("TextEdit (pid 4413, com.apple.TextEdit)");
    expect(text).toContain('Window: id:812 "Untitled" (900x700 @ 220,140)');
    expect(text).toContain("Visible elements: 61  Focused: #12  Coordinates: window");
    expect(text).toContain("Truncated: no");
    expect(text).toContain("coordinate x/y = screenshot pixels / 2");
    expect(text).toContain("App=com.apple.TextEdit (pid 4413)");
    // Never the pixels themselves: they go to a file, and the marker points at it.
    expect(text).not.toContain(PNG.slice(0, 40));
    expect(text).toContain("cast:image");
  });

  test("an unverified action says attempted, names the path, and hands over the command that would settle it", async () => {
    await run(["set-value", "--app", "com.apple.TextEdit", "--element-index", "12", "--value", "hi"], {
      answers: { result: actionResult({ path: "synthetic", targetWindowId: 812 }) },
    });
    // A helper too old to send the tree it acted on: say how to look instead.
    expect(stdout()).toContain(
      "Set value attempted via synthetic, unverified (synthetic input). 61 visible elements in current window. " +
        "Use `cast computer get-app-state --app com.apple.TextEdit --window-id 812` to inspect.",
    );
  });

  test("an action prints what it changed, by depth and body, so shifted indexes are not changes", async () => {
    const before = 'App=A (pid 1)\nWindow: "W", App: A.\n\n0 window W\n\t1 button Sign\n\t2 text hello\n\nThe focused UI element is 0 window W.';
    const after =
      'App=A (pid 1)\nWindow: "W", App: A.\n\n0 window W\n\t1 popover\n\t\t2 cell, Secondary Actions: insert signature\n\t3 button Sign\n\t4 text hello\n\nThe focused UI element is 2 cell, Secondary Actions: insert signature.';
    const result = actionResult({ path: "accessibility", actionName: "AXPress" });
    result.snapshot.treeText = after;
    result.baselineTreeText = before;
    await run(["click", "--app", "A", "--element-index", "1"], { answers: { result } });
    const text = stdout();
    expect(text).toContain("Click attempted via accessibility (AXPress), unverified (accessibility action unasserted).");
    expect(text).toContain("Changes: 2 added, 0 removed");
    expect(text).toContain("+   1 popover");
    expect(text).toContain("+     2 cell, Secondary Actions: insert signature");
    expect(text).not.toContain("button Sign\n+");
    expect(text).toContain("The focused UI element is 2 cell");
  });

  test("an action that changed nothing says so, which is how an ignored press shows", async () => {
    const result = actionResult({ path: "accessibility", actionName: "AXPress" });
    result.baselineTreeText = result.snapshot.treeText;
    await run(["click", "--app", "A", "--element-index", "1"], { answers: { result } });
    expect(stdout()).toContain("No change in the window's tree.");
  });

  test("--json reports changes in place of the tree it compared against", async () => {
    const result = actionResult({ path: "accessibility" });
    result.baselineTreeText = result.snapshot.treeText.replace("0 window Untitled", "0 window Old");
    await run(["click", "--app", "A", "--element-index", "1", "--json"], { answers: { result } });
    const body = JSON.parse(stdout());
    expect(body.baselineTreeText).toBeUndefined();
    expect(body.changes.added).toEqual(["0 window Untitled"]);
    expect(body.changes.removed).toEqual(["0 window Old"]);
  });

  test("a read-back verification is the only thing that reads as completed", async () => {
    await run(["set-value", "--app", "A", "--element-index", "12", "--value", "hi"], {
      answers: { result: actionResult({ path: "accessibility", verification: { state: "verified", property: "value" } }) },
    });
    expect(stdout()).toContain("Set value completed via accessibility, verified (value)");
    expect(stdout()).not.toContain("before assuming it worked");
  });

  test("a window that changed drops the selector, which no longer resolves", async () => {
    await run(["click", "--app", "A", "--element-index", "1"], {
      answers: {
        result: actionResult({ path: "accessibility", targetWindowId: 812, verification: { state: "unverified", reason: "window_changed" } }),
      },
    });
    expect(stdout()).toContain("The target window is gone");
    expect(stdout()).toContain("Next: `cast computer get-app-state --app A`.");
    expect(stdout()).not.toContain("--window-id");
  });

  test("a helper that reports no action metadata cannot look verified", async () => {
    await run(["click", "--app", "A", "--element-index", "1"], { answers: { result: actionResult(undefined) } });
    expect(stdout()).toContain("Click attempted, unverified (verification metadata unavailable)");
  });

  test("every action result ends its sentence with an explicit verdict", async () => {
    const result = actionResult({ path: "accessibility", actionName: "AXPress" });
    result.baselineTreeText = result.snapshot.treeText;
    await run(["click", "--app", "A", "--element-index", "1"], { answers: { result } });
    expect(stdout()).toContain("Verdict: suspected no-op, nothing in the tree changed.");
  });

  test("an action that was sent and never answered says the outcome is unknown; one refused says nothing was done", async () => {
    await run(["click", "--app", "A", "--element-index", "1"], {
      answers: { error: new ComputerError("action_timeout", "Press got no answer", { outcomeUnknown: true }) },
    });
    expect(stderr()).toContain("Verdict: outcome unknown, it was sent and never answered.");
    await run(["click", "--app", "A", "--element-index", "42", "--json"], {
      answers: { error: new ComputerError("element_not_found", "element 42 is stale") },
    });
    expect(JSON.parse(stdout()).verdict.state).toBe("refused");
  });

  test("an error prints the message and its recovery, and exits 1", async () => {
    const r = await run(["click", "--app", "A", "--element-index", "42"], {
      answers: { error: new ComputerError("element_not_found", "element 42 is stale; run get-app-state again") },
    });
    expect(r.exit).toBe(1);
    expect(stderr()).toContain("element 42 is stale");
    expect(stderr()).toContain("Never infer an index from `elementCount`");
    expect(stdout()).toBe("");
  });
});

describe("--json", () => {
  test("the screenshot is the helper's path, never base64", async () => {
    await run(["get-app-state", "--app", "A", "--json"]);
    const payload = JSON.parse(stdout());
    expect(payload.ok).toBe(true);
    expect(payload.screenshot.data).toBeUndefined();
    expect(payload.screenshot.path).toBe(path.join(tmp, "codecast-computer", "snap-1-screenshot.png"));
    expect(payload.screenshot.scale).toBe(2);
    expect(fs.readFileSync(payload.screenshot.path).length).toBe(Buffer.from(PNG, "base64").length);
    // Nothing about the tree changes on the way through.
    expect(payload.snapshot.treeText).toContain("App=com.apple.TextEdit");
    expect(stdout()).not.toContain("cast:image");
  });

  test("an action's --json carries its verdict", async () => {
    const result = actionResult({ path: "accessibility" });
    result.baselineTreeText = result.snapshot.treeText.replace("0 window Untitled", "0 window Old");
    await run(["click", "--app", "A", "--element-index", "1", "--json"], { answers: { result } });
    expect(JSON.parse(stdout()).verdict).toEqual({ state: "confirmed", why: "the window changed" });
  });

  test("the capture expires in a day, so a stale path is readable as stale", async () => {
    await run(["get-app-state", "--app", "A", "--json"]);
    const { expiresAt } = JSON.parse(stdout()).screenshot;
    const hours = (Date.parse(expiresAt) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.5);
    expect(hours).toBeLessThan(24.5);
  });

  test("a skipped capture stays skipped and writes nothing", async () => {
    await run(["get-app-state", "--app", "A", "--no-screenshot", "--json"], {
      answers: { result: { ...snapshotResult({ shot: false }), screenshotStatus: { state: "skipped", reason: "no_screenshot_flag" } } },
    });
    const payload = JSON.parse(stdout());
    expect(payload.screenshot).toBeNull();
    expect(payload.screenshotStatus).toEqual({ state: "skipped", reason: "no_screenshot_flag" });
    expect(fs.existsSync(path.join(tmp, "codecast-computer"))).toBe(false);
  });

  test("a helper failure is the flat envelope with ok first, the code, and the recovery", async () => {
    const r = await run(["get-app-state", "--app", "A", "--json"], {
      answers: { error: new ComputerError("permission_denied", "Accessibility is not granted") },
    });
    expect(r.exit).toBe(1);
    const envelope = JSON.parse(stdout());
    expect(Object.keys(envelope)[0]).toBe("ok");
    expect(envelope).toMatchObject({ ok: false, code: "permission_denied", message: "Accessibility is not granted" });
    expect(envelope.recovery.join(" ")).toContain("cast computer permissions");
  });
});

describe("`permissions` reads; only --open-settings raises", () => {
  const status = {
    platform: "darwin",
    helperAppPath: "/Users/x/.codecast/computer/codecast computer.app",
    helperUnavailableReason: null,
    permissions: [
      { id: "accessibility", status: "granted" },
      { id: "screenshots", status: "not-granted" },
    ],
  } as const;

  function permissionsDouble() {
    const calls: { fn: string; id?: string }[] = [];
    const api = {
      getPermissionStatus: async () => status,
      readPermissionStatus: async (id?: string) => {
        calls.push({ fn: "readPermissionStatus", id });
        return { ...status, permissionId: id, launchedHelper: false, nextStep: "Grant Screen Recording to codecast computer, then retry get-app-state." };
      },
      openPermissionSettings: async (id?: string) => {
        calls.push({ fn: "openPermissionSettings", id });
        return { ...status, permissionId: id, launchedHelper: true, nextStep: null };
      },
      resetPermissions: async () => {
        calls.push({ fn: "resetPermissions" });
        return { ...status, bundleId: "sh.codecast.computer" };
      },
      formatPermissionsReport: () => ["Computer permissions checked."],
    } as unknown as ComputerPermissionApi;
    return { calls, permissions: async () => api };
  }

  test("the bare read never launches the settings window, even with a grant missing", async () => {
    // Why: this is the diagnostic six error recoveries send an agent to, and
    // it used to take the human's screen on exactly the machines that run it
    // (ct-49667).
    const d = permissionsDouble();
    await run(["permissions"], { permissions: d.permissions });
    expect(d.calls).toEqual([{ fn: "readPermissionStatus", id: undefined }]);
  });

  test("--id alone still only reports", async () => {
    const d = permissionsDouble();
    await run(["permissions", "--id", "screenshots"], { permissions: d.permissions });
    expect(d.calls).toEqual([{ fn: "readPermissionStatus", id: "screenshots" }]);
  });

  test("--open-settings is the explicit ask, and carries the id", async () => {
    const d = permissionsDouble();
    const r = await run(["permissions", "--open-settings", "--id", "accessibility", "--json"], { permissions: d.permissions });
    expect(d.calls).toEqual([{ fn: "openPermissionSettings", id: "accessibility" }]);
    expect(JSON.parse(stdout())).toMatchObject({ launchedHelper: true });
  });

  test("a bad --id is refused before either call", async () => {
    const d = permissionsDouble();
    const r = await run(["permissions", "--open-settings", "--id", "camera"], { permissions: d.permissions });
    expect(r.exit).toBe(1);
    expect(d.calls).toEqual([]);
  });

  test("--reset is unchanged", async () => {
    const d = permissionsDouble();
    await run(["permissions", "--reset"], { permissions: d.permissions });
    expect(d.calls).toEqual([{ fn: "resetPermissions" }]);
  });
});

describe("an invented verb fails loudly", () => {
  test("`cast computer bogus` exits 1 with nothing usable on stdout", async () => {
    const r = await run(["bogus"]);
    expect(r.exit).toBe(1);
    expect(stdout()).toBe("");
    expect(stderr()).toContain("unknown command 'computer bogus'");
  });
});

describe("registration cost", () => {
  const staticImports = (file: string): string[] =>
    [...fs.readFileSync(file, "utf8").matchAll(/^import\s+(?!type\b)[^;]*from\s+"([^"]+)"/gm)].map((m) => m[1]);

  test("the command group loads no helper machinery until a verb runs", () => {
    // A static import of the client, the permission probe or the embedded
    // helper bundle would put that graph on the cost of `cast --help` and of
    // every unrelated verb.
    //
    // Two modules are exceptions, and both are free for the same reason:
    // index.ts imports each of them itself, and index.ts is what loads this
    // file (through the group's `load()`), so both are already in the module
    // registry before this one can be evaluated. commandGroupLookup.js reads
    // this group's description from commandGroups.js, the single copy the
    // registration below reads back (ct-49848); commandSuggestion.js is the guarded suggester that gives a
    // typo under `cast computer` a next step (ct-49879).
    //
    // The second assertion is what keeps that reasoning true instead of
    // remembered: drop either import from index.ts and this fails here, where
    // the carve-out is claimed, rather than quietly costing every verb.
    const free = ["../commandGroupLookup.js", "../commandSuggestion.js"];
    expect(staticImports(path.join(import.meta.dir, "cli.ts"))).toEqual(free);
    const startup = staticImports(path.resolve(import.meta.dir, "..", "index.ts"));
    // index.ts reaches commandGroupLookup.js through commandGroupActivation.js,
    // which loads it just as early.
    expect(startup).toContain("./commandGroupActivation.js");
    expect(staticImports(path.resolve(import.meta.dir, "..", "commandGroupActivation.ts"))).toContain("./commandGroupLookup.js");
    expect(startup).toContain("./commandSuggestion.js");
  });

  test("nothing on the CLI's startup path pulls the computer feature in", () => {
    // index.ts and doctor.ts are both evaluated before any verb runs. They may
    // reach the feature only through this registration (which is types and
    // commander) or a dynamic import inside an action.
    const src = path.resolve(import.meta.dir, "..");
    const offenders: string[] = [];
    for (const file of ["index.ts", "doctor.ts"]) {
      for (const spec of staticImports(path.join(src, file))) {
        if (spec.startsWith("./computer/") && spec !== "./computer/cli.js") offenders.push(`${file} imports ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
