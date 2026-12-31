// A <template shadowrootmode> becomes a shadow root as the page is parsed, the
// one place a live canvas's runtime could not see a frame being added. So the
// attribute is renamed before the parser reads it, and nothing else is touched:
// a script keeps its shadowRoot, a text its words.
//
// Where a tag starts depends on everything before it (comments, quotes, what a
// script wrote), so none of that is guessed. Every "<template" counts as a tag
// and is read as the HTML standard's tokenizer would, all of them side by side
// in one pass: a real tag is always among them.

const NAME_NEXT = 1, NAME = 2, NAMED = 4, VALUE_NEXT = 8, BARE = 16, DOUBLE = 32, SINGLE = 64;
const TAG = "<template";
const STARTS = /<template(?=[\t\n\f\r />])/gi;
const PARTIAL = new RegExp(`${[...TAG].reduceRight((rest, c) => `${c}(?:${rest})?`, "")}$`, "i");

/** `html` with every declarative shadow root made an ordinary template. `open` is where a template tag with no end
 *  begins, the text's length when there is none. */
export function defuseShadowTemplates(html: string): { html: string; open: number } {
  const starts = Array.from(html.matchAll(STARTS), (m) => m.index + TAG.length);
  const attribute = /shadowroot/iy;
  let out = "", copied = 0, next = 0, live = 0, open = html.length;
  for (let i = starts[0] ?? html.length; i < html.length; i++) {
    if (i === starts[next]) {
      if (!live) open = i - TAG.length;
      live |= NAME_NEXT;
      next++;
    }
    const c = html[i]!;
    const space = c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f";
    let to = 0, named = false;
    if (live & (NAME_NEXT | NAMED) && c !== ">" && c !== "/" && !space && !(c === "=" && !(live & NAME_NEXT))) named = true;
    if (named) to |= NAME;
    if (live & NAME_NEXT && (space || c === "/")) to |= NAME_NEXT;
    if (live & (NAME | NAMED)) {
      if (space) to |= NAMED;
      else if (c === "/") to |= NAME_NEXT;
      else if (c === "=") to |= VALUE_NEXT;
      else if (c !== ">") to |= NAME;
    }
    if (live & VALUE_NEXT) to |= space ? VALUE_NEXT : c === '"' ? DOUBLE : c === "'" ? SINGLE : c === ">" ? 0 : BARE;
    if (live & BARE) to |= space ? NAME_NEXT : c === ">" ? 0 : BARE;
    if (live & DOUBLE) to |= c === '"' ? NAME_NEXT : DOUBLE;
    if (live & SINGLE) to |= c === "'" ? NAME_NEXT : SINGLE;
    attribute.lastIndex = i;
    if (named && attribute.test(html)) {
      out += `${html.slice(copied, i)}data-`;
      copied = i;
    }
    live = to;
    if (!live) {
      open = html.length;
      if (next === starts.length) break;
      i = starts[next]! - 1;
    }
  }
  return { html: out + html.slice(copied), open };
}

/** document.write in a live canvas. The parser takes what is written piece by piece, so a template tag is kept back
 *  until the piece that ends it: in two halves, or finished by the page's own text, it would get past the renaming. */
export function writeDefused(write: (html: string) => void): (html: string) => void {
  let kept = "";
  return (piece) => {
    const html = kept + piece;
    const { open } = defuseShadowTemplates(html);
    const end = Math.min(open, html.search(PARTIAL) >>> 0);
    kept = html.slice(end);
    write(defuseShadowTemplates(html.slice(0, end)).html);
  };
}
