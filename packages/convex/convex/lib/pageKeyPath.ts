// The gate keys of a locked folder page, carried in the path of its own files:
// `_k/k=<token>~e=<token>/css/site.css`. A relative address drops the page's
// query but keeps its folder, so a stylesheet, a script and whatever a
// stylesheet names in turn all arrive with the reader's keys. A key in the path
// is the same key as in the query and passes the same gates.
// The edge worker (infra/artifact-edge/worker.js) knows this shape too, and
// keeps nothing asked for through it.
const KEY = "[mke]=[A-Za-z0-9._-]+";
const KEYED = new RegExp(`^_k/(${KEY}(?:~${KEY})*)/(.*)$`);

/** The folder a page's files are asked for under, for a reader who holds `keys`; "" when the page has no lock. */
export function keyedFolder(keys: URLSearchParams): string {
  const parts = [...keys].map(([name, token]) => `${name}=${token}`);
  return parts.length ? `_k/${parts.join("~")}/` : "";
}

/** A path under a page taken apart: the keys it carries and what it asks for; null when it carries none. */
export function readKeyedPath(tail: string): { keys: URLSearchParams; tail: string } | null {
  const m = KEYED.exec(tail);
  return m ? { keys: new URLSearchParams(m[1].replace(/~/g, "&")), tail: m[2] } : null;
}

const HREF = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

/** Where a folder page's relative addresses start: `folder` itself, or the
 * page's own relative base inside it. Null when the page points its base
 * somewhere outside its folder, which stays as written. */
function baseHref(markup: string, folder: string): string | null {
  for (const [tag] of markup.matchAll(/<base\s(?:"[^"]*"|'[^']*'|[^"'>])*>/gi)) {
    const m = HREF.exec(tag);
    if (!m) continue;
    const own = (m[1] ?? m[2] ?? m[3]).trim();
    if (/^(?:[a-z][a-z0-9+.-]*:|[/\\])/i.test(own)) return null;
    const { pathname } = new URL(own, "https://page.invalid/in/");
    return pathname.startsWith("/in/") ? folder + pathname.slice("/in/".length) : null;
  }
  return folder;
}

/** Inject <base> right after <head> for bundle docs so relative asset URLs
 * resolve under the slug (under _k/ behind a lock, and _v/N/ for past versions).
 * A browser takes the address from the first <base> that has one and the target
 * from the first that has one, so ours goes ahead of the page's own. */
export function injectBase(html: string, folder: string): string {
  // Same length, so an index into it is an index into the page.
  const markup = html.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[\s\S]*?(?:<\/\1|$)/gi, (m) => " ".repeat(m.length));
  const href = baseHref(markup, folder);
  if (href === null) return html;
  const head = /<head[^>]*>/i.exec(markup);
  const at = head ? head.index + head[0].length : 0;
  return `${html.slice(0, at)}<base href="${href}">${html.slice(at)}`;
}
