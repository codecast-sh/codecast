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

/** Inject <base> right after <head> for bundle docs so relative asset URLs
 * resolve under the slug (under _k/ behind a lock, and _v/N/ for past versions). */
export function injectBase(html: string, href: string): string {
  if (/<base\s/i.test(html)) return html;
  const headMatch = html.match(/<head[^>]*>/i);
  if (!headMatch) return `<base href="${href}">` + html;
  const at = html.indexOf(headMatch[0]) + headMatch[0].length;
  return html.slice(0, at) + `<base href="${href}">` + html.slice(at);
}
