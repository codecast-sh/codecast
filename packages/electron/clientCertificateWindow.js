// Codecast > Client Certificate…, and the picker the first request to a server
// that wants a certificate opens (clientCertificate.js holds the rules and the
// memory). Only the OS can list the certificates the person owns, and only when
// a server asks, so the picker is the one place the app offers them; the menu
// item shows which identity is remembered and lets the person choose again.
//
// The picker is a local data: page with no preload, so it has no bridge. It
// answers by navigating to "codecast-answer:cert:<position>" or
// "codecast-answer:cancel", which main reads off will-navigate and cancels (as
// accessHeadersWindow.js does). The answer is a position in the list main sent,
// checked against its length, never data the page made up: the page is handed
// each certificate's subject, issuer and expiry to read, and nothing else.
const { describeCert, certScope, rememberedIdentities } = require("./clientCertificate");

const ANSWER_SCHEME = "codecast-answer:";

const UNSAFE_IN_SCRIPT = new RegExp(`[<>&${String.fromCharCode(0x2028, 0x2029)}]`, "g");
const escapeJson = (value) => JSON.stringify(value).replace(UNSAFE_IN_SCRIPT, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

function certPromptUrl({ origin, rows }) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Client Certificate</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
  html, body { margin: 0; background: #002b36; color: #93a1a1; font: 13px "JetBrains Mono", ui-monospace, SFMono-Regular, monospace; }
  form { padding: 20px; display: flex; flex-direction: column; gap: 12px; }
  .title { color: #eee8d5; }
  .list { display: flex; flex-direction: column; gap: 6px; max-height: 260px; overflow: auto; }
  label.item { display: flex; gap: 10px; align-items: flex-start; padding: 8px 10px; background: #073642; border-radius: 6px; cursor: pointer; }
  label.item:has(input:checked) { outline: 1px solid #2aa198; }
  .name { color: #eee8d5; }
  .sub { color: #657b83; }
  .expired { color: #dc322f; }
  .bar { display: flex; justify-content: flex-end; gap: 8px; }
  button { font: inherit; color: #93a1a1; background: #073642; border: 0; border-radius: 6px; padding: 7px 14px; cursor: pointer; }
  button[type=submit] { color: #002b36; background: #2aa198; }
</style></head><body>
<form id="form"><div class="title" id="title"></div><div class="list" id="list"></div>
<div class="bar"><button type="button" id="cancel">Cancel</button><button type="submit">Use Certificate</button></div></form>
<script>
  const state = ${escapeJson({ origin, rows })};
  const answer = (value) => { location.href = ${escapeJson(ANSWER_SCHEME)} + value; };
  document.getElementById("title").textContent = state.origin + " asks for a client certificate";
  const list = document.getElementById("list");
  state.rows.forEach((r, i) => {
    const label = document.createElement("label"); label.className = "item";
    const input = document.createElement("input"); input.type = "radio"; input.name = "cert"; input.value = String(i); if (i === 0) input.checked = true;
    const text = document.createElement("div");
    const name = document.createElement("div"); name.className = "name"; name.textContent = r.subject || "(no name)";
    const sub = document.createElement("div"); sub.className = "sub" + (r.expired ? " expired" : ""); sub.textContent = (r.issuer ? "from " + r.issuer : "") + (r.expires ? (r.issuer ? ", " : "") + (r.expired ? "expired " : "until ") + r.expires : "");
    text.append(name, sub); label.append(input, text); list.append(label);
  });
  document.getElementById("form").onsubmit = (e) => { e.preventDefault(); const c = document.querySelector("input[name=cert]:checked"); answer(c ? "cert:" + c.value : "cancel"); };
  document.getElementById("cancel").onclick = () => answer("cancel");
  addEventListener("keydown", (e) => { if (e.key === "Escape") answer("cancel"); });
</script></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/** What a navigation of the window says: a position below `count`, null for Cancel, undefined for anything that is no answer. */
function certAnswer(url, count) {
  if (typeof url !== "string" || !url.startsWith(ANSWER_SCHEME)) return undefined;
  const said = url.slice(ANSWER_SCHEME.length);
  if (said === "cancel") return null;
  const m = /^cert:(\d{1,4})$/.exec(said);
  if (!m) return undefined;
  const index = Number(m[1]);
  return index < count ? index : undefined;
}

/** The candidates, newest-expiring valid ones first, as the page reads them. */
function orderCandidates(candidates) {
  return [...candidates].sort((a, b) => {
    const da = describeCert(a);
    const db = describeCert(b);
    if (da.expired !== db.expired) return da.expired ? 1 : -1;
    return (b.validExpiry ?? 0) - (a.validExpiry ?? 0);
  });
}

/** Resolves to the picked certificate, or null when the person cancels or closes the window. */
function askCertificate(BrowserWindow, { origin, candidates }) {
  const ordered = orderCandidates(candidates);
  // Modal over a window the person can see, so the picker cannot open behind the main window and leave the app looking hung. A hidden
  // parent is no parent: the main window is created hidden and shown on ready-to-show, which cannot fire while the first load waits on
  // this very picker, and on macOS a modal is a sheet on its parent, so a sheet on a hidden window is invisible.
  const usable = (w) => w && !w.isDestroyed() && w.isVisible?.() === true;
  const focused = BrowserWindow.getFocusedWindow?.();
  const parent = usable(focused) ? focused : BrowserWindow.getAllWindows?.().find(usable);
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      ...(parent ? { parent, modal: true } : {}),
      width: 520,
      height: 220 + Math.min(ordered.length, 5) * 56,
      useContentSize: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      title: "Client Certificate",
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
      const said = certAnswer(url, ordered.length);
      if (said === undefined) return;
      answer = said === null ? null : ordered[said];
      if (!win.isDestroyed()) win.close();
    });
    win.once("ready-to-show", () => win.show());
    win.on("closed", () => resolve(answer));
    win.loadURL(certPromptUrl({ origin, rows: ordered.map(describeCert) }));
  });
}

/** The menu's one action: which identity is remembered for each of the server's origins, and a way to choose again. */
function createCertEditor({ dialog, settings, relaunch, customServer }) {
  let busy = false;
  async function run() {
    if (!customServer) return;
    const stored = settings.load();
    const remembered = rememberedIdentities({ settings: stored, customServer });
    const origins = [...certScope({ settings: stored, customServer })];
    const lines = origins.map((origin) => {
      const known = remembered.get(origin);
      return known ? `${origin}\n  ${known.subject || "(no name)"}${known.issuer ? `, from ${known.issuer}` : ""}` : `${origin}\n  none chosen yet`;
    });
    const { response } = await dialog.showMessageBox({
      type: "info",
      message: "Client certificate",
      detail: `${lines.join("\n\n")}\n\nIf your server asks for a client certificate, Codecast picks one from this computer's certificate store the first time and uses it from then on. ${remembered.size > 0 ? "Choose Again forgets the choice and restarts Codecast." : ""}`.trim(),
      buttons: remembered.size > 0 ? ["Close", "Choose Again"] : ["Close"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1 || remembered.size === 0) return;
    settings.update({ customServerCert: undefined });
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

module.exports = { certPromptUrl, certAnswer, orderCandidates, askCertificate, createCertEditor, ANSWER_SCHEME };
