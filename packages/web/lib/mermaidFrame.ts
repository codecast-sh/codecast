// Draws mermaid diagrams in a hidden frame that can load nothing from outside.
//
// A diagram's source is untrusted (conversations sync across a team), and
// mermaid puts labels, pictures and styles in the document while it measures
// them, before it hands back an SVG. In the app's own document each of those
// could fetch from any address, which trustedImageOrigins.ts exists to stop.
// Here the frame's policy stops it, and the SVG that comes back still goes
// through sanitizeDiagramSvg before it is shown.
import type { Mermaid } from "mermaid";

type MermaidWindow = Window & { mermaid?: Mermaid };

const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/** Only mermaid's own file runs, pictures are inline ones, and fonts come from where the app gets its own. */
export function mermaidFramePolicy(origin: string): string {
  return [
    "default-src 'none'",
    `script-src ${origin}`,
    `style-src 'unsafe-inline' ${origin} https://fonts.googleapis.com`,
    `font-src data: ${origin} https://fonts.gstatic.com`,
    "img-src data:",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

export function mermaidFrameDoc(origin: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${attr(mermaidFramePolicy(origin))}"></head><body style="margin:0"></body></html>`;
}

/** The app's font faces, so a label measures in the frame as wide as it will draw in the app. */
function addAppFonts(doc: Document): void {
  let faces = "";
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      const base = sheet.href ?? document.baseURI;
      for (const rule of Array.from(sheet.cssRules)) {
        if (rule instanceof CSSFontFaceRule) faces += rule.cssText.replace(/url\("?([^")]+)"?\)/g, (_, u: string) => `url("${new URL(u, base).href}")`);
      }
    } catch {
      // Another origin's sheet cannot be read, only linked again.
      if (!sheet.href) continue;
      const link = doc.createElement("link");
      link.rel = "stylesheet";
      link.href = sheet.href;
      doc.head.append(link);
    }
  }
  const style = doc.createElement("style");
  style.textContent = faces;
  doc.head.append(style);
}

/** Settles when `el` has loaded; rejects when it could not. */
function loaded(el: HTMLElement, add: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    el.addEventListener("load", () => resolve(), { once: true });
    el.addEventListener("error", () => reject(new Error("Diagrams could not be loaded")), { once: true });
    add();
  });
}

async function openFrame(): Promise<MermaidWindow> {
  const { default: script } = await import("mermaid/dist/mermaid.min.js?url");
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.inert = true;
  // Laid out at the window's size, as the page itself is: some diagrams take their width from it.
  frame.style.cssText = `position:fixed;left:-20000px;top:0;width:${window.innerWidth}px;height:${window.innerHeight}px;border:0;visibility:hidden;pointer-events:none;`;
  frame.srcdoc = mermaidFrameDoc(window.location.origin);
  try {
    await loaded(frame, () => document.body.append(frame));
    const win = frame.contentWindow as MermaidWindow;
    const tag = win.document.createElement("script");
    tag.src = new URL(script, document.baseURI).href;
    await loaded(tag, () => win.document.head.append(tag));
    // After the script: a slow font sheet holds up no diagram.
    addAppFonts(win.document);
    return win;
  } catch (err) {
    frame.remove();
    throw err;
  }
}

let opened: Promise<MermaidWindow> | null = null;

/** One frame for the page. A failed one is forgotten, so the next diagram tries again. */
function mermaidWindow(): Promise<MermaidWindow> {
  return (opened ??= openFrame().catch((err) => {
    opened = null;
    throw err;
  }));
}

// Mermaid's config is global, so it is set again only when the page's theme
// differs from the one the last diagram drew in. A light page draws light
// diagrams; the dark palette is the one this file always used.
let configured: { win: Window; theme: "dark" | "light" } | null = null;

function configure(win: MermaidWindow, theme: "dark" | "light") {
  if (configured?.win === win && configured.theme === theme) return;
  configured = { win, theme };
  win.mermaid!.initialize(theme === "dark"
    ? {
      startOnLoad: false,
      theme: "dark",
      themeVariables: {
        darkMode: true,
        background: "#0f1117",
        primaryColor: "#1e2535",
        primaryTextColor: "#c9d1d9",
        primaryBorderColor: "#30363d",
        lineColor: "#8b949e",
        secondaryColor: "#161b22",
        tertiaryColor: "#21262d",
      },
      fontFamily: "inherit",
    }
    : { startOnLoad: false, theme: "default", fontFamily: "inherit" });
}

/** Text in the frame takes the face the app's page has now, loaded before anything is measured in it. */
async function matchFont(win: Window) {
  const { fontWeight, fontSize, lineHeight, fontFamily, letterSpacing } = getComputedStyle(document.body);
  Object.assign(win.document.body.style, { fontWeight, fontSize, lineHeight, fontFamily, letterSpacing });
  await win.document.fonts.load(`${fontWeight} ${fontSize} ${fontFamily}`).catch(() => {});
}

/** The diagram as mermaid's SVG. Not yet safe to show: pass it through sanitizeDiagramSvg. */
export async function drawMermaid(id: string, code: string, theme: "dark" | "light"): Promise<string> {
  const win = await mermaidWindow();
  await matchFont(win);
  configure(win, theme);
  try {
    return (await win.mermaid!.render(id, code)).svg;
  } catch (err) {
    // An image shape waits for its picture, and the frame loads none from outside.
    if ((err as Error)?.name === "EncodingError") throw new Error("It uses a picture from another site, which is not loaded.");
    throw err;
  }
}
