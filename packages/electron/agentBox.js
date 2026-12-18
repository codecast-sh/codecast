// Pure logic for the agent box: a small window that floats over every app,
// like the Mac calculator. The person drags it onto a window, the box names
// that window, and only when they press Look does it take a picture of that
// one window and open a new session holding it (ct-112021, Cam's idea 1).
// Kept free of electron imports so it is unit-testable (agentBox.test.js);
// main.js owns the window and the I/O.
//
// What it may see is the person's explicit choice, step by step:
//   - Dropping the box names a window (its app and title, from the window
//     list, which reads no pixels). Nothing is captured.
//   - Look captures that one window, by its id, through the `codecast
//     computer` helper, which holds the Screen Recording grant; the desktop
//     app holds none (computerPermissions.js). Never the screen, never
//     another window, and the box shows it is looking while it does.
//   - The picture lands in the new-session composer as an attachment, where
//     the person sees it and can remove it; nothing is sent until they send.
//     The session starts as theirs alone (ComposeView, shot.personal).
//
// The setting is PER MACHINE (settings.json `agentBox`), like the dock: a box
// is a fixture of one screen. Off until this machine turns it on (the tray).

const DEFAULT_AGENT_BOX = { enabled: false, x: null, y: null };
const BOX_SIZE = { width: 300, height: 64 };

function mergeAgentBox(persisted) {
  const p = persisted && typeof persisted === "object" ? persisted : {};
  return {
    enabled: p.enabled === true,
    x: Number.isFinite(p.x) ? Math.round(p.x) : null,
    y: Number.isFinite(p.y) ? Math.round(p.y) : null,
  };
}

// Where the box sits: where the person last left it while that is still on
// a display, else the bottom right of the work area.
function placeAgentBox(area, size, setting) {
  const width = Math.min(size.width, area.width);
  const height = Math.min(size.height, area.height);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
  const fits = setting.x != null && setting.y != null
    && setting.x >= area.x - width / 2 && setting.x <= area.x + area.width - width / 2
    && setting.y >= area.y && setting.y <= area.y + area.height - height / 2;
  const x = fits ? clamp(setting.x, area.x, area.x + area.width - width) : area.x + area.width - width - 24;
  const y = fits ? clamp(setting.y, area.y, area.y + area.height - height) : area.y + area.height - height - 24;
  return { x, y, width, height };
}

// Every on-screen window, front to back, read through CoreGraphics from JXA:
// owner, title, bounds and id, no pixels and no permission needed (a title
// may be null without Screen Recording; the app name is always there).
const WINDOW_LIST_JXA = `ObjC.import('CoreGraphics');
function run() {
  const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID));
  const out = [];
  for (let i = 0; i < list.count; i++) {
    const w = list.objectAtIndex(i);
    const get = (k) => { const v = w.objectForKey(k); return v.isNil() ? null : ObjC.deepUnwrap(v); };
    out.push({ id: get('kCGWindowNumber'), pid: get('kCGWindowOwnerPID'), app: get('kCGWindowOwnerName'), title: get('kCGWindowName'), layer: get('kCGWindowLayer'), b: get('kCGWindowBounds') });
  }
  return JSON.stringify(out);
}`;

// The window list's JSON → ordinary app windows (layer 0), front to back.
function parseWindowList(stdout) {
  let rows;
  try {
    rows = JSON.parse(String(stdout));
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r) => r && r.layer === 0 && Number.isFinite(r.id) && Number.isFinite(r.pid) && r.b)
    .map((r) => ({
      id: r.id,
      pid: r.pid,
      app: typeof r.app === "string" ? r.app : "",
      title: typeof r.title === "string" && r.title ? r.title : null,
      bounds: { x: r.b.X, y: r.b.Y, width: r.b.Width, height: r.b.Height },
    }));
}

// The window the box was dropped on: the frontmost one under the box's
// centre, big enough to be a real window, and never the box itself. A
// Codecast window counts like any other: it is what the person sees there,
// and skipping it would name a window hidden behind it.
function windowUnder(windows, point, boxWindowId) {
  return windows.find((w) => {
    if (w.id === boxWindowId) return false;
    const b = w.bounds;
    if (b.width < 120 || b.height < 80) return false;
    return point.x >= b.x && point.x < b.x + b.width && point.y >= b.y && point.y < b.y + b.height;
  }) ?? null;
}

// The box's own CoreGraphics window id, from Electron's media source id
// ("window:<id>:0" on macOS).
const boxWindowId = (mediaSourceId) => Number(/^window:(\d+):/.exec(String(mediaSourceId))?.[1]) || null;

// What the box shows of a target, and what goes to the page: never more than
// the name. The id and pid stay in main, so the page cannot ask for any
// window other than the one the person dropped the box on.
const targetLabel = (w) => (w ? { app: w.app || "This window", title: w.title } : null);

// `cast computer get-app-state` for exactly one window. --no-inline keeps the
// picture out of any conversation; the helper writes it to a 0600 file.
const lookArgs = (w) => ["computer", "get-app-state", "--app", `pid:${w.pid}`, "--window-id", String(w.id), "--json", "--no-inline"];

// The helper's answer → the picture's path, or why there is none. A capture
// that failed still answers ok:true, with the failure in screenshotStatus;
// a command that failed answers ok:false with the code on top. Which grant
// is missing is read from the message, the rule the CLI's own setup hint
// uses (cli/src/computer/errors.ts grantSetupLines).
const GRANT_CODES = ["permission_denied", "screenshot_failed", "accessibility_error"];
const GONE_CODES = ["window_not_found", "window_stale", "app_not_found"];

function readLook(result) {
  if (!result || typeof result !== "object") return { error: "helper" };
  const path = result.screenshot && typeof result.screenshot.path === "string" ? result.screenshot.path : null;
  if (result.ok && path) return { path };
  const failed = result.ok === false ? result : result.screenshotStatus?.state === "failed" ? result.screenshotStatus : {};
  const code = String(failed.code || "");
  const message = String(failed.message || "");
  if (GRANT_CODES.includes(code) && /Screen Recording/.test(message)) return { error: "permission", grant: "screen" };
  if (GRANT_CODES.includes(code) && /Accessibility/.test(message)) return { error: "permission", grant: "accessibility" };
  if (code === "screen_locked") return { error: "locked" };
  if (GONE_CODES.includes(code)) return { error: "gone" };
  return { error: "helper" };
}

// Where the box goes on this machine's screens: the display it was left on,
// else the primary one.
const boxDisplayPoint = (setting) => (setting.x != null && setting.y != null ? { x: setting.x, y: setting.y } : null);

module.exports = {
  DEFAULT_AGENT_BOX,
  BOX_SIZE,
  mergeAgentBox,
  placeAgentBox,
  WINDOW_LIST_JXA,
  parseWindowList,
  windowUnder,
  boxWindowId,
  targetLabel,
  lookArgs,
  readLook,
  boxDisplayPoint,
};
