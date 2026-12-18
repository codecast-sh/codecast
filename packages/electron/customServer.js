// A self-hosted Codecast in place of codecast.sh.
//
// The person picks it in the app menu (Codecast > Use Another Server…) and
// nowhere else: they type the web app's address in a small local window, then
// a native dialog names the origin and says it gets the desktop app's native
// access, with Cancel as the default. No deep link, page IPC or query string
// can set it, because the origin it names gets the whole bridge.
// Codecast > Use codecast.sh clears it.
//
// The choice is `customServer` in settings.json, an https origin, and it takes
// effect on a relaunch: the shell's origin list, the preload's flag and every
// window's load URL are fixed at startup. A stored value that is not an https
// origin is ignored, so the app falls back to codecast.sh.
//
// Startup precedence (resolveServer): CODECAST_URL, a developer override, wins;
// then the local dev site, where this run may use it and settings.json says
// so; then the custom server; then codecast.sh. The custom origin becomes the
// base URL that shellAuthority.shellOrigins adds to the list, exactly as
// CODECAST_URL's does, so it gets what codecast.sh gets and no other origin
// gains anything. Main passes it to the preload as CUSTOM_SERVER_FLAG.
//
// Kept free of electron so it is unit-testable (customServer.test.js); main.js
// supplies BrowserWindow, dialog, settings and the relaunch.
const { PROD_URL, LOCAL_DEV_URL } = require("./shellAuthority");

/**
 * The https origin an address names, or null. `bareHost` lets a typed
 * "codecast.example.com" mean https. The local dev site has its own switch.
 */
function normalizeServerUrl(input, { bareHost = false } = {}) {
  if (typeof input !== "string") return null;
  let text = input.trim();
  if (!text || text.length > 2048) return null;
  if (bareHost && !/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  if (!URL.canParse(text)) return null;
  const url = new URL(text);
  if (url.protocol !== "https:" || url.username || url.password || !url.hostname) return null;
  return url.origin === LOCAL_DEV_URL ? null : url.origin;
}

/** The custom server settings.json holds, or null for none, codecast.sh or a malformed value. */
function storedServer(value) {
  const origin = normalizeServerUrl(value);
  return origin && origin !== PROD_URL ? origin : null;
}

/** The URL this run loads, and the custom server when that is what it loads. */
function resolveServer({ envUrl, localDev, settings }) {
  if (envUrl) return { baseUrl: envUrl, customServer: null };
  if (localDev && settings?.env === "local") return { baseUrl: LOCAL_DEV_URL, customServer: null };
  const customServer = storedServer(settings?.customServer);
  return { baseUrl: customServer ?? PROD_URL, customServer };
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// The address window: a local page with no preload, so it has no bridge. It
// answers through its title ("answer:set:<address>" or "answer:cancel"),
// which main reads off page-title-updated; the native confirm comes after.
// Not the fragment: Chromium refuses a page's own navigation of a data: URL.
function serverPromptUrl(current) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Use Another Server</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
  html, body { margin: 0; background: #002b36; color: #93a1a1; font: 13px "JetBrains Mono", ui-monospace, SFMono-Regular, monospace; }
  form { padding: 20px; display: flex; flex-direction: column; gap: 12px; }
  label { color: #eee8d5; }
  input { font: inherit; color: #eee8d5; background: #073642; border: 1px solid #586e75; border-radius: 6px; padding: 7px 9px; outline: none; }
  input:focus { border-color: #2aa198; }
  div { display: flex; justify-content: flex-end; gap: 8px; }
  button { font: inherit; color: #93a1a1; background: #073642; border: 0; border-radius: 6px; padding: 7px 18px; cursor: pointer; }
  button[type=submit] { color: #002b36; background: #2aa198; }
</style></head><body>
<form id="form"><label for="url">Web app address</label>
<input id="url" type="text" inputmode="url" spellcheck="false" autocomplete="off" placeholder="https://codecast.example.com" value="${escapeHtml(current ?? "")}" autofocus>
<div><button type="button" id="cancel">Cancel</button><button type="submit">Continue</button></div></form>
<script>
  const answer = (value) => { document.title = "answer:" + value; };
  document.getElementById("form").onsubmit = (e) => { e.preventDefault(); answer("set:" + encodeURIComponent(document.getElementById("url").value)); };
  document.getElementById("cancel").onclick = () => answer("cancel");
  addEventListener("keydown", (e) => { if (e.key === "Escape") answer("cancel"); });
</script></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/** What the address window's title says: the typed text, null for Cancel, undefined for no answer yet. */
function promptAnswer(title) {
  if (typeof title !== "string" || !title.startsWith("answer:")) return undefined;
  const said = title.slice("answer:".length);
  if (said === "cancel") return null;
  if (!said.startsWith("set:")) return undefined;
  try {
    return decodeURIComponent(said.slice(4));
  } catch {
    return undefined;
  }
}

function askAddress(BrowserWindow, current) {
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      width: 460,
      height: 150,
      useContentSize: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      title: "Use Another Server",
      backgroundColor: "#002b36",
      show: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    // Windows and Linux would hang the app menu on it.
    win.removeMenu?.();
    let answer = null;
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("will-navigate", (event) => event.preventDefault());
    win.on("page-title-updated", (event, title) => {
      const said = promptAnswer(title);
      if (said === undefined) return;
      event.preventDefault();
      answer = said;
      if (!win.isDestroyed()) win.close();
    });
    win.once("ready-to-show", () => win.show());
    win.on("closed", () => resolve(answer));
    win.loadURL(serverPromptUrl(current));
  });
}

/**
 * The menu's two actions. `current` is the custom server this run loads (or
 * null), `envUrl` is CODECAST_URL, `settings` is settingsFile, `relaunch`
 * restarts the app.
 */
function createServerSwitch({ BrowserWindow, dialog, settings, relaunch, current, envUrl }) {
  let busy = false;
  const once = (fn) => async () => {
    if (busy) return;
    busy = true;
    try {
      await fn();
    } finally {
      busy = false;
    }
  };

  const choose = once(async () => {
    if (envUrl) {
      await dialog.showMessageBox({
        type: "info",
        message: "CODECAST_URL is set",
        detail: `This run loads ${envUrl} from the CODECAST_URL environment variable, which wins over a server chosen here. Start Codecast without it to use another server.`,
        buttons: ["OK"],
      });
      return;
    }
    const typed = await askAddress(BrowserWindow, current);
    if (typed === null) return;
    const origin = normalizeServerUrl(typed, { bareHost: true });
    if (!origin) {
      await dialog.showMessageBox({
        type: "warning",
        message: "Codecast can't use that address",
        detail: "Enter your Codecast web app's https address, like https://codecast.example.com.",
        buttons: ["OK"],
      });
      return;
    }
    if (origin === PROD_URL) return void (await resetNow());
    if (origin === current) return;
    const { response } = await dialog.showMessageBox({
      type: "warning",
      message: `Use ${origin} as your Codecast server?`,
      detail: `Codecast will load its app from ${origin} and give that site the same native access codecast.sh has: notifications, shortcuts, screen sharing, the microphone and camera, and the rest of the desktop bridge. Continue only if you run or trust this server.\n\nCodecast restarts to switch.`,
      buttons: ["Cancel", "Use This Server"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return;
    // A header sealed for the old server, and the certificate chosen for it, are not carried to the new one.
    settings.update({ customServer: origin, customServerAccess: undefined, customServerCert: undefined });
    relaunch();
  });

  async function resetNow() {
    if (!current) return;
    const { response } = await dialog.showMessageBox({
      type: "question",
      message: "Switch back to codecast.sh?",
      detail: `Codecast stops using ${current} and restarts.`,
      buttons: ["Cancel", "Switch"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return;
    settings.update({ customServer: undefined, customServerAccess: undefined, customServerCert: undefined });
    relaunch();
  }

  return { choose, reset: once(resetNow) };
}

module.exports = { normalizeServerUrl, storedServer, resolveServer, serverPromptUrl, promptAnswer, createServerSwitch };
