// Codecast > Access Headers…: where the person enters the headers their
// server's access proxy wants (accessHeaders.js holds the rules and the
// storage). Shown only while a self-hosted server is chosen, and only the menu
// opens it: no deep link, page IPC or query string can set a header.
//
// The window is a local data: page with no preload, so it has no bridge. It
// answers by navigating to "codecast-answer:headers:<json>" or
// "codecast-answer:cancel", which main reads off will-navigate and cancels. A
// window title would be simpler, but Chromium cuts a title at 4096 characters
// and one long value is as many, so the answer would arrive as broken JSON and
// Save would do nothing. A navigation URL carries the longest form this window
// can send. A native confirm names the addresses before anything is
// saved, and Cancel is its default. The page is handed the names of what is
// saved, never a value: a saved value's field stays empty with "Saved" in it,
// and an empty field keeps the saved value.
//
// Saved headers take effect on a relaunch, like the server itself.
const { MAX_ACCESS_HEADERS, validateAccessHeaders, resolveAccess, sealAccess, savedNames } = require("./accessHeaders");
const { normalizeServerUrl } = require("./customServer");

const ANSWER_SCHEME = "codecast-answer:";

// JSON that is safe inside a script element: no tag can close it, and the two
// line separators a script string may not hold are escaped.
const UNSAFE_IN_SCRIPT = new RegExp(`[<>&${String.fromCharCode(0x2028, 0x2029)}]`, "g");
const escapeJson = (value) => JSON.stringify(value).replace(UNSAFE_IN_SCRIPT, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

// The two proxies' header names, for a one-press start.
const PRESETS = [
  { label: "Cloudflare Access", names: ["CF-Access-Client-Id", "CF-Access-Client-Secret"] },
  { label: "Pangolin", names: ["P-Access-Token-Id", "P-Access-Token"] },
];

function headersPromptUrl({ saved, convex }) {
  const state = { saved, convex: convex ?? "", max: MAX_ACCESS_HEADERS, presets: PRESETS };
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Access Headers</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
  html, body { margin: 0; background: #002b36; color: #93a1a1; font: 13px "JetBrains Mono", ui-monospace, SFMono-Regular, monospace; }
  form { padding: 20px; display: flex; flex-direction: column; gap: 10px; }
  label { color: #eee8d5; }
  .row { display: flex; gap: 8px; align-items: center; }
  input { font: inherit; color: #eee8d5; background: #073642; border: 1px solid #586e75; border-radius: 6px; padding: 7px 9px; outline: none; min-width: 0; flex: 1; }
  input:focus { border-color: #2aa198; }
  input::placeholder { color: #657b83; }
  button { font: inherit; color: #93a1a1; background: #073642; border: 0; border-radius: 6px; padding: 7px 14px; cursor: pointer; }
  button[type=submit] { color: #002b36; background: #2aa198; }
  .x { padding: 7px 10px; flex: none; }
  .bar { display: flex; justify-content: space-between; gap: 8px; }
  .bar div { display: flex; gap: 8px; }
</style></head><body>
<form id="form"><div id="rows" style="display:flex;flex-direction:column;gap:8px"></div>
<div class="bar"><div id="presets"></div><div><button type="button" id="add">Add header</button></div></div>
<label for="convex">Convex address, if it is a different host</label>
<input id="convex" type="text" inputmode="url" spellcheck="false" autocomplete="off" placeholder="https://convex.example.com">
<div class="bar"><span></span><div><button type="button" id="cancel">Cancel</button><button type="submit">Save</button></div></div></form>
<script>
  const state = ${escapeJson(state)};
  const rows = document.getElementById("rows");
  const answer = (value) => { location.href = ${escapeJson(ANSWER_SCHEME)} + value; };
  function addRow(name, saved) {
    if (rows.children.length >= state.max) return;
    const row = document.createElement("div"); row.className = "row";
    const n = document.createElement("input"); n.placeholder = "Name"; n.value = name || ""; n.spellcheck = false; n.autocomplete = "off";
    const v = document.createElement("input"); v.type = "password"; v.placeholder = saved ? "Saved" : "Value"; v.autocomplete = "off"; v.dataset.saved = saved ? "1" : "";
    const x = document.createElement("button"); x.type = "button"; x.className = "x"; x.textContent = "x"; x.setAttribute("aria-label", "Remove header");
    x.onclick = () => row.remove();
    row.append(n, v, x); rows.append(row);
  }
  for (const name of state.saved) addRow(name, true);
  document.getElementById("convex").value = state.convex;
  for (const p of state.presets) {
    const b = document.createElement("button"); b.type = "button"; b.textContent = p.label;
    b.onclick = () => { for (const name of p.names) if (![...rows.querySelectorAll("input:not([type=password])")].some((i) => i.value.toLowerCase() === name.toLowerCase())) addRow(name, false); };
    document.getElementById("presets").append(b);
  }
  if (!state.saved.length) addRow("", false);
  document.getElementById("add").onclick = () => addRow("", false);
  document.getElementById("form").onsubmit = (e) => {
    e.preventDefault();
    const list = [...rows.children].map((r) => ({ name: r.children[0].value, value: r.children[1].value, keep: r.children[1].dataset.saved === "1" }));
    answer("headers:" + encodeURIComponent(JSON.stringify({ rows: list, convex: document.getElementById("convex").value })));
  };
  document.getElementById("cancel").onclick = () => answer("cancel");
  addEventListener("keydown", (e) => { if (e.key === "Escape") answer("cancel"); });
</script></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/** What a navigation of the window says: the form, null for Cancel, undefined for anything that is no answer. */
function headersAnswer(url) {
  if (typeof url !== "string" || !url.startsWith(ANSWER_SCHEME)) return undefined;
  const said = url.slice(ANSWER_SCHEME.length);
  if (said === "cancel") return null;
  if (!said.startsWith("headers:")) return undefined;
  try {
    const form = JSON.parse(decodeURIComponent(said.slice("headers:".length)));
    if (!form || typeof form !== "object" || !Array.isArray(form.rows)) return undefined;
    return {
      convex: typeof form.convex === "string" ? form.convex : "",
      rows: form.rows.map((r) => ({ name: String(r?.name ?? ""), value: String(r?.value ?? ""), keep: r?.keep === true })),
    };
  } catch {
    return undefined;
  }
}

function askHeaders(BrowserWindow, state) {
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      width: 560,
      height: 330,
      useContentSize: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      title: "Access Headers",
      backgroundColor: "#002b36",
      show: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    win.removeMenu?.();
    let answer = null;
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("will-navigate", (event, url) => {
      event.preventDefault();
      const said = headersAnswer(url);
      if (said === undefined) return;
      answer = said;
      if (!win.isDestroyed()) win.close();
    });
    win.once("ready-to-show", () => win.show());
    win.on("closed", () => resolve(answer));
    win.loadURL(headersPromptUrl(state));
  });
}

/**
 * The menu's one action. `customServer` is the self-hosted server this run
 * loads, `vault` seals the values, `settings` is settingsFile and `relaunch`
 * restarts the app.
 */
function createHeadersEditor({ BrowserWindow, dialog, settings, relaunch, vault, customServer }) {
  let busy = false;
  const say = (message, detail) => dialog.showMessageBox({ type: "warning", message, detail, buttons: ["OK"] });

  async function run() {
    if (!customServer) return;
    const stored = settings.load();
    const { names, convex } = savedNames({ settings: stored, customServer });
    const form = await askHeaders(BrowserWindow, { saved: names, convex });
    if (form === null) return;

    // An empty field of a saved row keeps its saved value.
    const kept = new Map();
    if (names.length) for (const h of resolveAccess({ settings: stored, customServer, vault }).origins.get(customServer) ?? []) kept.set(h.name.toLowerCase(), h.value);
    const rows = form.rows
      .map((r) => ({ name: r.name, value: r.value.trim() || (r.keep ? kept.get(r.name.trim().toLowerCase()) ?? "" : "") }))
      .filter((r) => r.name.trim() || r.value.trim());
    const check = validateAccessHeaders(rows);
    if (!check.ok) return void (await say("Codecast can't use these headers", check.error));

    let convexOrigin = null;
    if (form.convex.trim()) {
      convexOrigin = normalizeServerUrl(form.convex, { bareHost: true });
      if (!convexOrigin) return void (await say("Codecast can't use that Convex address", "Enter your Convex backend's https address, like https://convex.example.com."));
    }

    if (check.headers.length === 0) {
      // No headers, but a Convex address: kept alone, so a client certificate (clientCertificate.js) is also presented to a Convex host that is not the web host.
      const keep = convexOrigin ? { origin: customServer, convex: convexOrigin, headers: [] } : undefined;
      const savedConvex = typeof stored.customServerAccess?.convex === "string" ? stored.customServerAccess.convex : null;
      if (!stored.customServerAccess && !keep) return;
      if (names.length === 0) {
        // Nothing saved but a Convex address: unchanged is nothing to do, and an emptied field clears it (keep is then undefined).
        if (savedConvex === convexOrigin) return;
        settings.update({ customServerAccess: keep });
        return relaunch();
      }
      const { response } = await dialog.showMessageBox({
        type: "question",
        message: "Remove the access headers?",
        detail: `Codecast stops sending them to ${customServer} and restarts.`,
        buttons: ["Cancel", "Remove"],
        defaultId: 0,
        cancelId: 0,
      });
      if (response !== 1) return;
      settings.update({ customServerAccess: keep });
      return relaunch();
    }

    if (!vault.available()) {
      return void (await say("Codecast can't save these headers", "This computer has no secure store for the values (the keychain on macOS, the system secret service on Linux), so Codecast will not keep them."));
    }
    const targets = [customServer, ...(convexOrigin && convexOrigin !== customServer ? [convexOrigin] : [])];
    const { response } = await dialog.showMessageBox({
      type: "warning",
      message: `Send ${check.headers.length === 1 ? "this header" : "these headers"} to ${targets.join(" and ")}?`,
      detail: `${check.headers.map((h) => h.name).join(", ")}\n\nThey go to ${targets.length === 1 ? "that address" : "those addresses"} only, never to another site and never after a redirect. The values are kept in this computer's secure store.\n\nCodecast restarts to apply them.`,
      buttons: ["Cancel", "Save Headers"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return;
    settings.update({ customServerAccess: sealAccess({ origin: customServer, convex: convexOrigin, headers: check.headers, vault }) });
    relaunch();
  }

  return {
    edit: async () => {
      if (busy) return;
      busy = true;
      try {
        await run();
      } finally {
        busy = false;
      }
    },
  };
}

module.exports = { headersPromptUrl, headersAnswer, askHeaders, createHeadersEditor, PRESETS, ANSWER_SCHEME };
