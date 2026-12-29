// Apart from liveCanvas.ts, which carries the bundled runtime: this much every message needs, that only a live canvas.

const QUOTED = /"[^"]*"|'[^']*'/g;

/** Whether a finished tag carries an on… attribute, its value quoted or not. Quoted values are emptied first, so words
 *  inside one ("set online = yes") never count. One pass over the tags: the code is untrusted and can be long. */
function hasHandler(code: string): boolean {
  for (const [tag] of code.matchAll(/<[a-z](?:"[^"]*"|'[^']*'|[^"'<>])*>?/gi)) {
    if (tag.endsWith(">") && /[\s/"]on[a-z]+\s*=/i.test(tag.replace(QUOTED, '""'))) return true;
  }
  return false;
}

/** Whether a canvas needs a document of its own: it is a whole HTML page (its html, head and body styles and linked
 *  stylesheets mean nothing inside the app's), or has code to run, a script or a handler on an element. A page or a
 *  last script with no end is a canvas still streaming in. */
export function isLiveCanvas(code: string): boolean {
  if (isPageCanvas(code)) return true;
  const script = code.search(/<script[\s>]/i);
  if (script >= 0) return code.toLowerCase().lastIndexOf("</script") > script && !/<script[\s>](?![\s\S]*<\/script)/i.test(code);
  return hasHandler(code);
}

/** A whole HTML page, which brings its own margins and backdrop. */
export function isPageCanvas(code: string): boolean {
  return /^\s*(<!--[\s\S]*?-->\s*)*(<!doctype\s+html[^>]*>\s*)?<html[\s>]/i.test(code) && /<\/html\s*>\s*$/i.test(code);
}
