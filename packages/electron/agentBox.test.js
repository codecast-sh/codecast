const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mergeAgentBox, placeAgentBox, BOX_SIZE, WINDOW_LIST_JXA, parseWindowList, windowUnder, targetLabel, lookArgs, readLook, boxDisplayPoint, boxWindowId } = require("./agentBox");

test("off unless turned on, and a junk position is dropped", () => {
  assert.deepEqual(mergeAgentBox(undefined), { enabled: false, x: null, y: null });
  assert.deepEqual(mergeAgentBox({ enabled: "yes", x: "10", y: Infinity, extra: 1 }), { enabled: false, x: null, y: null });
  assert.deepEqual(mergeAgentBox({ enabled: true, x: 100.4, y: 200.6 }), { enabled: true, x: 100, y: 201 });
});

test("sits where it was left while that is on screen, else the bottom right", () => {
  const area = { x: 0, y: 25, width: 1512, height: 957 };
  assert.deepEqual(placeAgentBox(area, BOX_SIZE, mergeAgentBox({ x: 400, y: 300 })), { x: 400, y: 300, ...BOX_SIZE });
  const fallback = { x: 1512 - BOX_SIZE.width - 24, y: 25 + 957 - BOX_SIZE.height - 24, ...BOX_SIZE };
  assert.deepEqual(placeAgentBox(area, BOX_SIZE, mergeAgentBox({})), fallback);
  // A display that was unplugged: the saved spot is nowhere on this one.
  assert.deepEqual(placeAgentBox(area, BOX_SIZE, mergeAgentBox({ x: 3000, y: 300 })), fallback);
});

const LIST = JSON.stringify([
  { id: 9, pid: 10, app: "Codecast", title: "Agent box", layer: 0, b: { X: 380, Y: 280, Width: 300, Height: 64 } },
  { id: 5, pid: 20, app: "Window Server", title: null, layer: 25, b: { X: 0, Y: 0, Width: 2000, Height: 30 } },
  { id: 7, pid: 30, app: "Slack", title: "#founders", layer: 0, b: { X: 300, Y: 200, Width: 900, Height: 700 } },
  { id: 8, pid: 40, app: "Google Chrome", title: null, layer: 0, b: { X: 0, Y: 0, Width: 1800, Height: 1000 } },
  { id: 6, pid: 50, app: "Tiny", title: "tooltip", layer: 0, b: { X: 500, Y: 300, Width: 40, Height: 20 } },
]);

test("the window list keeps ordinary app windows, front to back", () => {
  const rows = parseWindowList(LIST);
  assert.deepEqual(rows.map((w) => w.id), [9, 7, 8, 6]);
  assert.deepEqual(rows[1], { id: 7, pid: 30, app: "Slack", title: "#founders", bounds: { x: 300, y: 200, width: 900, height: 700 } });
  assert.deepEqual(parseWindowList("not json"), []);
});

test("dropped on a window: the frontmost one under its centre, never the box itself or a sliver", () => {
  const rows = parseWindowList(LIST);
  assert.equal(windowUnder(rows, { x: 530, y: 312 }, 9)?.app, "Slack");
  assert.equal(windowUnder(rows, { x: 100, y: 100 }, 9)?.app, "Google Chrome");
  assert.equal(windowUnder(rows, { x: 1900, y: 1100 }, 9), null);
});

test("dropped on a Codecast window, it names that window, not the one hidden behind it", () => {
  const withInbox = JSON.parse(LIST);
  withInbox.splice(1, 0, { id: 11, pid: 10, app: "Codecast", title: "Inbox", layer: 0, b: { X: 200, Y: 150, Width: 1200, Height: 800 } });
  const rows = parseWindowList(JSON.stringify(withInbox));
  assert.deepEqual(windowUnder(rows, { x: 530, y: 312 }, 9)?.id, 11);
  assert.equal(boxWindowId("window:2196:0"), 2196);
  assert.equal(boxWindowId(""), null);
});

test("the page learns only the window's name; looking targets that one window by id", () => {
  const slack = parseWindowList(LIST)[1];
  assert.deepEqual(targetLabel(slack), { app: "Slack", title: "#founders" });
  assert.equal(targetLabel(null), null);
  assert.deepEqual(lookArgs(slack), ["computer", "get-app-state", "--app", "pid:30", "--window-id", "7", "--json", "--no-inline"]);
});

test("the helper's answer: a picture, or which grant is missing, or why there is none", () => {
  assert.deepEqual(readLook({ ok: true, screenshot: { format: "png", path: "/tmp/x.png" } }), { path: "/tmp/x.png" });
  // The helper's real shapes (cli/src/computer/types.ts, errors.ts): a failed
  // capture still answers ok:true, with the failure in screenshotStatus.
  const noScreen = { ok: true, screenshotStatus: { state: "failed", code: "screenshot_failed", message: "Screen Recording permission is required to capture the window." } };
  assert.deepEqual(readLook(noScreen), { error: "permission", grant: "screen" });
  const noAx = { ok: false, code: "permission_denied", message: "Accessibility permission is required for Codecast Computer." };
  assert.deepEqual(readLook(noAx), { error: "permission", grant: "accessibility" });
  assert.deepEqual(readLook({ ok: false, code: "screen_locked", message: "The screen is locked." }), { error: "locked" });
  assert.deepEqual(readLook({ ok: true, screenshotStatus: { state: "failed", code: "screenshot_failed", message: "The window server returned no image." } }), { error: "helper" });
  assert.deepEqual(readLook({ ok: false, code: "window_not_found", message: "No window 2205 for pid 54902." }), { error: "gone" });
  assert.deepEqual(readLook(null), { error: "helper" });
});

test("a box left on a second display is placed on that display", () => {
  assert.deepEqual(boxDisplayPoint(mergeAgentBox({ x: 2400, y: 300 })), { x: 2400, y: 300 });
  assert.equal(boxDisplayPoint(mergeAgentBox({})), null);
});

test("the window list script runs on this Mac", { skip: process.platform !== "darwin" }, () => {
  const out = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", WINDOW_LIST_JXA], { encoding: "utf8" });
  assert.ok(Array.isArray(JSON.parse(out)));
});
