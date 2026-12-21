// A self-hosted Codecast in place of codecast.sh.
//
// The person picks it in the app menu (Codecast > Server > Add Server…) and
// nowhere else: they type the web app's address in a small local window, then
// a native dialog names the origin and says it gets the desktop app's native
// access, with Cancel as the default. No deep link, page IPC or query string
// can set it, because the origin it names gets the whole bridge.
// Codecast > Server lists every server the person has confirmed this way, next
// to codecast.sh, and switches between them without signing out of any.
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
// Several servers: `servers` in settings.json is the book of confirmed ones,
// keyed by origin. A server enters it only through the confirmed add flow below,
// so a switch can only name an origin the person already confirmed, and the
// origin list and the bridge rules stay what startup made them. What belongs to
// one server while it is not the one loaded (its sealed access headers and its
// remembered certificate) is parked under its own origin and brought back when
// it is loaded again, never read by another. Sign-in lives in the web app's own
// per-origin storage and a switch never clears it; only removing a server does,
// and for the loaded one that happens at the next start, before any window loads
// (serverStorage.js): its page would write the storage again until then. A
// clear that waits is checked against the settings of the start that runs it,
// so a server listed again since, or one that shares its host, loses nothing;
// and adding or switching to a server settles the clears naming it first.
//
// Kept free of electron so it is unit-testable (customServer.test.js); main.js
// supplies BrowserWindow, dialog, settings and the relaunch.
const { PROD_URL, LOCAL_DEV_URL } = require("./shellAuthority");
const { pendingClearPatch, settlePendingClears } = require("./serverStorage");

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

/** The confirmed custom servers: the book's keys in the order they were added, then the active one if it is not there, valid https origins only. */
function knownServers(settings) {
  const book = settings?.servers && typeof settings.servers === "object" && !Array.isArray(settings.servers) ? settings.servers : {};
  const out = new Set();
  for (const key of [...Object.keys(book), settings?.customServer]) {
    const origin = storedServer(key);
    if (origin) out.add(origin);
  }
  return [...out];
}

const sealedFor = (record, origin) => (record && typeof record === "object" && record.origin === origin ? record : undefined);

/** The book as it stands, with a parked record kept only for the origin it names. */
function bookOf(settings) {
  const book = {};
  for (const origin of knownServers(settings)) {
    const row = settings?.servers?.[origin];
    const access = sealedFor(row?.access, origin);
    const cert = sealedFor(row?.cert, origin);
    book[origin] = { ...(access ? { access } : {}), ...(cert ? { cert } : {}) };
  }
  return book;
}

/**
 * The settings.json patch that makes `target` (an origin in the book, or null
 * for codecast.sh) the server of the next run. The leaving server's headers and
 * certificate move into the book under its origin, and the target's move out
 * of it into the active slots the rest of the shell reads: a record is in one
 * place, and one that names another origin is dropped. A saved choice of the
 * local dev site is cleared too: it outranks the custom server at startup, so
 * it would send the relaunch back there.
 */
function switchPatch(settings, target) {
  const current = storedServer(settings?.customServer);
  const servers = bookOf(settings);
  if (current) {
    const access = sealedFor(settings.customServerAccess, current);
    const cert = sealedFor(settings.customServerCert, current);
    servers[current] = { ...(access ? { access } : {}), ...(cert ? { cert } : {}) };
  }
  const parked = target ? servers[target] : undefined;
  if (target) servers[target] = {};
  return { customServer: target ?? undefined, customServerAccess: parked?.access, customServerCert: parked?.cert, servers, ...(settings?.env === "local" ? { env: undefined } : {}) };
}

const accessOf = (settings, origin) => (settings?.customServer === origin ? settings.customServerAccess : settings?.servers?.[origin]?.access);
const convexOf = (settings, origin) => {
  const convex = accessOf(settings, origin)?.convex;
  return typeof convex === "string" && URL.canParse(convex) ? new URL(convex).origin : null;
};

/** Every origin something other than `origin` uses: codecast.sh, and each other server in the book with its Convex address. */
function originsInUse(settings, origin) {
  const used = new Set([PROD_URL]);
  for (const other of knownServers(settings)) {
    if (other === origin) continue;
    used.add(other);
    const convex = convexOf(settings, other);
    if (convex) used.add(convex);
  }
  return used;
}

/**
 * The origins whose web storage goes with a server: its web app, and the Convex
 * address saved with its access headers, unless another server or codecast.sh
 * uses that same origin (clearing it would sign them out too).
 */
function serverOrigins(settings, origin) {
  const convex = convexOf(settings, origin);
  const used = originsInUse(settings, origin);
  return [origin, ...(convex && convex !== origin && !used.has(convex) ? [convex] : [])];
}

/**
 * The host names whose cookies stay when `origin` is removed. A cookie belongs
 * to a host and ignores the port, so a server on another port of the same host
 * shares them, as does codecast.sh and any other server (or its Convex address).
 */
function sharedHosts(settings, origin) {
  return new Set([...originsInUse(settings, origin)].map((used) => new URL(used).hostname));
}

/**
 * What is in use right now, for a waiting clear that was frozen earlier: the
 * origins codecast.sh, every listed server (and its Convex address) and the
 * address this run loads (`loaded`) use, and their host names. `held` is the
 * loaded origin when nothing in the settings uses it (CODECAST_URL names it): a
 * record naming it waits for a start that does not load it.
 */
function liveServers(settings, loaded) {
  const origins = originsInUse(settings, null);
  const held = new Set();
  if (typeof loaded === "string" && URL.canParse(loaded)) {
    const origin = new URL(loaded).origin;
    if (!origins.has(origin)) held.add(origin);
    origins.add(origin);
  }
  return { origins, held, hosts: new Set([...origins].map((used) => new URL(used).hostname)) };
}

/** Settles the waiting clears (see settlePendingClears) against the settings of now. */
const settleClears = ({ settings, clearStorage, loaded, ...rest }) => settlePendingClears({ settings, clearStorage, inUse: (stored) => liveServers(stored, loaded), ...rest });

/** The patch that removes a server and everything parked for it, or null when the book does not hold it. */
function forgetPatch(settings, origin) {
  if (!knownServers(settings).includes(origin)) return null;
  const active = storedServer(settings?.customServer) === origin;
  const base = active ? { ...switchPatch(settings, null) } : {};
  // Only a switch leaves the local dev site: removing a server does not relaunch, so the next start must still load it.
  delete base.env;
  const servers = active ? base.servers : bookOf(settings);
  delete servers[origin];
  return { ...base, servers };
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
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Add Server</title>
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
      title: "Add Server",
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
 * The menu's actions. `current` is the custom server this run loads (or null),
 * `local` is whether it loads the local dev site, `envUrl` is CODECAST_URL,
 * `settings` is settingsFile, `relaunch` restarts the app (it may return a
 * promise), `clearStorage(origins, keepHosts)` drops the web storage of those
 * origins and the cookies of every host but `keepHosts`, and `refresh` rebuilds
 * the menu after a change that needs no relaunch.
 */
function createServerSwitch({ BrowserWindow, dialog, settings, relaunch, clearStorage, refresh, current, local = false, envUrl }) {
  let busy = false;
  const once = (fn) => async (...args) => {
    if (busy) return;
    busy = true;
    try {
      await fn(...args);
    } finally {
      busy = false;
    }
  };

  // A clear still waiting for a server about to be loaded runs now, while that server's page is not: otherwise the next start could wipe the sign-in it is about to make.
  // Resolves to whether it is done; when it is not, the person is told and the switch does not happen.
  // The start-up clear in main.js stops being waited on after 10 s, so it can still be running on this very record. The two runs are harmless together: a clear only removes what is there, a record is dropped by an update that re-reads the settings, and a drop of one already gone leaves the rest.
  async function settledFor(origins) {
    const naming = (record) => record.origins.some((origin) => origins.includes(origin));
    const failed = await settleClears({ settings, clearStorage, where: naming });
    if (!failed) return true;
    await dialog.showMessageBox({
      type: "warning",
      message: `Couldn't finish signing out of ${origins[0]}`,
      detail: `${origins[0]} was removed earlier and some of its stored data is still on this computer. Codecast could not clear it, so it did not switch. Try again, or restart Codecast first.`,
      buttons: ["OK"],
    });
    return false;
  }

  // CODECAST_URL wins over any stored choice, so no menu action can take effect under it.
  async function envWins() {
    if (!envUrl) return false;
    await dialog.showMessageBox({
      type: "info",
      message: "CODECAST_URL is set",
      detail: `This run loads ${envUrl} from the CODECAST_URL environment variable, which wins over a server chosen here. Start Codecast without it to use another server.`,
      buttons: ["OK"],
    });
    return true;
  }

  const choose = once(async () => {
    if (await envWins()) return;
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
    if (origin === PROD_URL) return void (await switchTo(null));
    if (origin === current) return;
    const { response } = await dialog.showMessageBox({
      type: "warning",
      message: `Use ${origin} as your Codecast server?`,
      detail: `Codecast will load its app from ${origin} and give that site the same native access codecast.sh has: notifications, shortcuts, screen sharing, the microphone and camera, and the rest of the desktop bridge. Continue only if you run or trust this server.\n\nYou stay signed in to the server you leave, and Codecast restarts to switch.`,
      buttons: ["Cancel", "Use This Server"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return;
    if (!(await settledFor([origin]))) return;
    // The old server's header and certificate are parked under its own origin, not carried to the new one.
    settings.update(switchPatch(settings.load(), origin));
    await relaunch();
  });

  // A switch to codecast.sh, or to a server the book already holds.
  // Resolves to whether it relaunched.
  async function switchTo(origin) {
    // The local dev site is none of the servers: leaving it for codecast.sh is a switch too.
    if (!local && (origin ?? null) === (current ?? null)) return false;
    const name = origin ?? "codecast.sh";
    const leaving = local ? new URL(LOCAL_DEV_URL).hostname : current ?? "codecast.sh";
    const { response } = await dialog.showMessageBox({
      type: "question",
      message: `Switch to ${name}?`,
      detail: `Codecast restarts on ${name}. You stay signed in to ${leaving}, and signing in again is not needed when you come back.`,
      buttons: ["Cancel", "Switch"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return false;
    if (origin && !(await settledFor([origin, convexOf(settings.load(), origin)].filter(Boolean)))) return false;
    settings.update(switchPatch(settings.load(), origin));
    await relaunch();
    return true;
  }

  // Only an origin the book holds can be named here: a new one goes through `choose`, which confirms it.
  // Electron has already ticked the radio item that was clicked, so unless this relaunches the menu is rebuilt to show the server that is still loaded.
  const use = once(async (origin) => {
    let relaunched = false;
    if (!(await envWins()) && (origin === null || knownServers(settings.load()).includes(origin))) relaunched = await switchTo(origin);
    if (!relaunched) refresh?.();
  });

  const forget = once(async (origin) => {
    if (await envWins()) return;
    if (!forgetPatch(settings.load(), origin)) return;
    const { response } = await dialog.showMessageBox({
      type: "warning",
      message: `Remove ${origin}?`,
      detail: `This signs you out of ${origin} on this computer and forgets its access headers and certificate. Your other servers stay signed in.${origin === current ? "\n\nCodecast switches to codecast.sh and restarts." : ""}`,
      buttons: ["Cancel", "Remove"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return;
    // The dialog can stay open a long while: what it is applied to is read again, not what the menu was built from.
    const stored = settings.load();
    const patch = forgetPatch(stored, origin);
    if (!patch) return;
    const record = { origins: serverOrigins(stored, origin), keepHosts: [...sharedHosts(stored, origin)].sort() };
    // The server leaves the list and its clear is recorded in one write: a crash after it still clears at the next start.
    settings.update({ ...patch, ...pendingClearPatch(stored, record) });
    // The loaded server's page keeps writing its storage until the process is gone, so its clear waits for the next start, before any window loads.
    if (origin === current) return void (await relaunch());
    const failed = await settlePendingClears({ settings, clearStorage, only: record });
    if (failed) {
      await dialog.showMessageBox({
        type: "warning",
        message: `Couldn't finish signing out of ${origin}`,
        detail: `${origin} is removed from the list, but some of its stored data is still on this computer. Codecast will try again the next time it starts.`,
        buttons: ["OK"],
      });
    }
    refresh?.();
  });

  return { choose, use, forget };
}

module.exports = { normalizeServerUrl, storedServer, knownServers, switchPatch, forgetPatch, serverOrigins, sharedHosts, liveServers, settleClears, resolveServer, serverPromptUrl, promptAnswer, createServerSwitch };
