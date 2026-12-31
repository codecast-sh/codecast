import { useCallback, type RefObject } from "react";
import { rootThemeKey } from "../lib/theme/rootThemeKey";
import { useTheme } from "../components/ThemeProvider";
import { useWatchEffect } from "./useWatchEffect";
import { PAGE_THEME_MESSAGE, PAGE_THEME_TOKENS, type PageThemeTokens } from "../../shared/render/pageTheme";

function readTokens(el: Element): PageThemeTokens {
  const style = getComputedStyle(el);
  const tokens: PageThemeTokens = {};
  for (const name of PAGE_THEME_TOKENS) {
    const value = style.getPropertyValue(`--${name}`).trim();
    if (value) tokens[name] = value;
  }
  return tokens;
}

const palettes = new WeakMap<HTMLElement, { key: string; tokens: PageThemeTokens }>();
/** The --sol-* values in force at `el` right now, whatever palette and visual
 *  style produced them: the window's, or those of a preview around it that
 *  shows another theme. The window's are read once per theme. */
export function liveTokens(el: Element | null = null): PageThemeTokens {
  if (el) return readTokens(el);
  const root = document.documentElement;
  const key = rootThemeKey(root);
  let held = palettes.get(root);
  if (held?.key !== key) {
    held = { key, tokens: readTokens(root) };
    palettes.set(root, held);
  }
  return { ...held.tokens };
}

/** The alpha of a computed CSS colour, in any syntax the browser serializes:
 *  `rgba(r, g, b, a)`, or `/ a` in `rgb()`, `color(srgb …)`, `oklab()` and the
 *  rest (a `color-mix()` background computes to `color(srgb … / a)`). */
export function colorAlpha(color: string): number {
  if (!color || color === "transparent") return 0;
  const args = /\(([^)]*)\)/.exec(color)?.[1] ?? "";
  const raw = args.includes("/") ? args.split("/").pop() : args.split(",")[3];
  if (raw === undefined) return 1;
  const value = parseFloat(raw);
  if (Number.isNaN(value)) return 1;
  return raw.trim().endsWith("%") ? value / 100 : value;
}

/** The opaque colour painted behind `el`: its nearest ancestor with a solid
 *  background. A page that paints itself with --sol-bg then shows no edge
 *  wherever it sits (a message, a decision card, a tinted bubble). */
function surfaceBehind(el: Element | null): string | null {
  for (let node = el?.parentElement; node; node = node.parentElement) {
    const bg = getComputedStyle(node).backgroundColor;
    if (colorAlpha(bg) >= 0.95) return bg;
  }
  return null;
}

/** The message a framed page listens for: a published markdown page reads the
 *  theme name, a published HTML page the token values too, any other page
 *  ignores it. It carries only colours, so it is posted to whatever origin the
 *  frame holds. */
function postTheme(frame: HTMLIFrameElement | null, theme: string, blend: boolean, inPlace: boolean) {
  try {
    const target = frame?.contentWindow;
    if (!target) return;
    const tokens = liveTokens(inPlace ? frame : null);
    const surface = blend ? surfaceBehind(frame) : null;
    if (surface) tokens["sol-bg"] = surface;
    target.postMessage({ type: PAGE_THEME_MESSAGE, theme, tokens }, "*");
  } catch {
    // The frame is mid-navigation; its load posts again.
  }
}

/**
 * Keep a framed page on the codecast palette and light or dark setting. Posts
 * on every theme or style change, and returns the load handler that posts again
 * for each new document the frame commits, so a navigation inside the frame
 * keeps it too. `blend` makes --sol-bg the surface the frame sits on, for a
 * page shown frameless inside the thread. `inPlace` reads the colours where the
 * frame stands, which a preview of another theme can change, not the window's:
 * only for a frame that needs it, since jsdom takes twice as long per level of
 * nesting to read one there and a test of a whole conversation never ends.
 */
export function useFrameTheme(frameRef: RefObject<HTMLIFrameElement | null>, { blend = false, inPlace = false } = {}) {
  const { theme, visualStyle } = useTheme();
  useWatchEffect(() => {
    // The provider swaps the root's classes in its own effect, which runs
    // after this one; read the tokens once that has painted. A colour theme
    // writes its variables inline on the root, so a change there posts too.
    let raf = requestAnimationFrame(() => postTheme(frameRef.current, theme, blend, inPlace));
    const observer =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => {
            cancelAnimationFrame(raf);
            raf = requestAnimationFrame(() => postTheme(frameRef.current, theme, blend, inPlace));
          });
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] });
    return () => {
      observer?.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [theme, visualStyle, blend, inPlace]);
  const onLoad = useCallback(() => postTheme(frameRef.current, theme, blend, inPlace), [frameRef, theme, blend, inPlace]);
  return { theme, onLoad };
}
