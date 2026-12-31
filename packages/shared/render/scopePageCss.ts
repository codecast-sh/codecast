/// <reference path="./css-tree.d.ts" />
import type { CssNode } from "css-tree";
import parse from "css-tree/parser";
import generate from "css-tree/generator";
import walk from "css-tree/walker";

// A whole page's stylesheet, rewritten so the page can be drawn inside another
// one. The page's <html> and <body> become elements of their own there, and
// the box around them stands in for the window: a rule about the window's
// width reads the box, and one about light or dark reads the host's theme.

/** The elements and class a page's `html`, `body` and `:root` are drawn as. */
export const PAGE_HTML = "page-html";
export const PAGE_BODY = "page-body";
export const PAGE_ROOT_CLASS = "page-root";
/** The container (`container: page / inline-size`) that stands in for the window. */
export const PAGE_CONTAINER = "page";

const SCREEN = /^(?:only\s+)?(?:screen|all)\s+and\s+/i;
const WIDTHS = /^\([^()]*\bwidth\b[^()]*\)(?:\s+and\s+\([^()]*\bwidth\b[^()]*\))*$/i;

/** The @container query that asks of the page's box what this @media query asks of the window, or null when it asks about anything but width. */
function containerQuery(media: string): string | null {
  const parts = media.split(",").map((q) => q.trim().replace(SCREEN, ""));
  if (!parts.every((q) => WIDTHS.test(q))) return null;
  return `${PAGE_CONTAINER} ${parts.length > 1 ? parts.map((q) => (/\)\s+and\s+\(/i.test(q) ? `(${q})` : q)).join(" or ") : parts[0]}`;
}

export function scopePageCss(css: string, theme: "light" | "dark"): string {
  let ast: CssNode;
  try {
    // Preludes stay text: a media query is rewritten as one.
    ast = parse(css, { parseAtrulePrelude: false, parseCustomProperty: true });
  } catch {
    return "";
  }
  walk(ast, (node, item, list) => {
    if (node.type === "TypeSelector" && /^(html|body)$/i.test(node.name)) node.name = node.name.toLowerCase() === "html" ? PAGE_HTML : PAGE_BODY;
    if (node.type === "PseudoClassSelector" && node.name.toLowerCase() === "root" && item) item.data = { type: "ClassSelector", name: PAGE_ROOT_CLASS };
    // The element's own container, or the page's box when it sits in none.
    if (node.type === "Dimension" && /^[sld]?v[wi]$/i.test(node.unit)) node.unit = "cqw";
    if (node.type !== "Atrule") return;
    // Fonts are the host's to load.
    if (node.name.toLowerCase() === "import" && item && list) {
      list.remove(item);
      return;
    }
    if (node.name.toLowerCase() !== "media" || node.prelude?.type !== "Raw") return;
    const media = node.prelude.value.replace(/\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)/gi, (_, mode: string) => (mode.toLowerCase() === theme ? "(min-width:0px)" : "(max-width:-1px)"));
    const query = containerQuery(media);
    if (query) node.name = "container";
    node.prelude.value = query ?? media;
  });
  return generate(ast);
}
