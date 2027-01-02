// The covers an installed app's window shows instead of its page: one short
// message and, at most, one control. The control is a codecast:// link that
// opens a new window, which electronHost.js takes (coverAction) and never
// hands to the OS. Plain words on a data: page, no script, no bridge.
const htmlEscape = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The cover as a data URL. `action` is {label, href} or absent. */
function coverUrl({ name, title, body, action }) {
  const link = action ? `<a href="${htmlEscape(action.href)}" target="_blank">${htmlEscape(action.label)}</a>` : "";
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${htmlEscape(name)}</title><style>
:root{color-scheme:light dark;font:14px -apple-system,"Segoe UI",system-ui,sans-serif}
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;text-align:center;background:Canvas;color:CanvasText}
h1{font-size:17px;font-weight:600;margin:0 0 6px}p{margin:0 0 16px;opacity:.7}
a{display:inline-block;padding:6px 14px;border-radius:6px;background:AccentColor;color:AccentColorText;text-decoration:none}
</style></head><body><main><h1>${htmlEscape(title)}</h1><p>${htmlEscape(body)}</p>${link}</main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/** The link the refusal covers carry. */
const ACCESS_HEADERS_LINK = "codecast://access-headers/";

/**
 * What a refusal says, for a cover (below) or for a Mac shim's own cover (macHost.js
 * sends these words over the socket): {title, body, headers}, `headers` meaning the
 * control that opens Access Headers goes with it. Null for a state it has no words for.
 * `words` maps a serverPages PageError code to its sentence (the Mac states that have no
 * cover of their own: no cookie, a cookie for the parent domain, the strict setting).
 */
function noticeWords({ state, name, host, words = {} }) {
  if (state === "proxy") return { title: "Access refused", body: `${host} did not let ${name} in.`, headers: true };
  if (state === "headers-gone") return { title: "Access headers removed", body: `${name} needs the access headers for ${host}.`, headers: true };
  if (state === "own-origin") return { title: "Needs its own page host", body: `${host} needs access headers now. Set ARTIFACT_EDGE_URL to a host of its own, then install ${name} again.`, headers: false };
  if (words[state]) return { title: `${name} cannot open`, body: words[state], headers: state === "cookie-gone" };
  return null;
}

/** The cover for a server's refusal, by its state: proxy, headers-gone or own-origin-now. Null for any other state. */
function noticeCover({ state, name, host }) {
  const w = noticeWords({ state, name, host });
  if (!w) return null;
  return coverUrl({ name, title: w.title, body: w.body, ...(w.headers ? { action: { label: "Open Access Headers", href: ACCESS_HEADERS_LINK } } : {}) });
}

module.exports = { coverUrl, noticeCover, noticeWords, ACCESS_HEADERS_LINK, htmlEscape };
