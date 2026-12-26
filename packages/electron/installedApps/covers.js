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

/** The cover for a server's refusal, by its state: proxy, headers-gone or own-origin-now. Null for any other state. */
function noticeCover({ state, name, host }) {
  if (state === "proxy") {
    return coverUrl({ name, title: "Access refused", body: `${host} did not let ${name} in.`, action: { label: "Open Access Headers", href: ACCESS_HEADERS_LINK } });
  }
  if (state === "headers-gone") {
    return coverUrl({ name, title: "Access headers removed", body: `${name} needs the access headers for ${host}.`, action: { label: "Open Access Headers", href: ACCESS_HEADERS_LINK } });
  }
  if (state === "own-origin") {
    return coverUrl({ name, title: "Needs its own page host", body: `${host} needs access headers now. Set ARTIFACT_EDGE_URL to a host of its own, then install ${name} again.` });
  }
  return null;
}

module.exports = { coverUrl, noticeCover, ACCESS_HEADERS_LINK, htmlEscape };
