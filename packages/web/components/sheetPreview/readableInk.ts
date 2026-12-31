// Whether a cell's text color reads on its fill. The two are snapped to the
// sheet's palette one by one, so a pair that was fine in the file (white on
// navy) can land on two shades of one color. The theme decides what each
// palette name looks like, so the answer is asked of the theme on screen.
import { useMemo, useState } from "react";
import type { PaletteColor } from "@codecast/shared/artifacts/sheets";
import { contrast, mixHex } from "../../lib/contrast";
import { cssVar } from "../../lib/solTheme";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { solVar } from "../sheets/cellPaint";
import { PALETTE_HEX } from "../sheets/paletteHex";

/** How strongly a cell's fill tints the page, in percent. */
export const FILL_PCT = 22;
/** WCAG AA for text of this size. */
const MIN_CONTRAST = 4.5;

/** The theme variable behind a palette color. */
const varOf = (c: PaletteColor) => solVar(c).slice(4, -1);

/** Whether text in one palette color reads on a fill of another. */
export type ReadsOn = (color: PaletteColor, fill: PaletteColor) => boolean;

/** The answer for a theme, given its value for each custom property (a hex, else the pair counts as unreadable). */
export function readsOnFill(token: (name: string) => string): ReadsOn {
  const hex = (c: PaletteColor) => token(varOf(c));
  const known = new Map<string, boolean>();
  return (color, fill) => {
    const key = `${color}/${fill}`;
    let ok = known.get(key);
    if (ok === undefined) known.set(key, (ok = contrast(hex(color), mixHex(hex(fill), FILL_PCT, token("--sol-bg"))) >= MIN_CONTRAST));
    return ok;
  };
}

/** Every theme value an answer can need, in one string, so a change to the page's root that is not a change of theme (a panel being dragged) re-renders nothing. */
function themeOnScreen(): string {
  if (typeof document === "undefined") return "{}";
  const styles = getComputedStyle(document.documentElement);
  const names = ["--sol-bg", ...(Object.keys(PALETTE_HEX) as PaletteColor[]).map(varOf)];
  return JSON.stringify(Object.fromEntries(names.map((name) => [name, cssVar(styles, name, "")])));
}

/** `readsOnFill` for the theme on screen, asked again when the theme changes. */
export function useReadsOnFill(): ReadsOn {
  const [theme, setTheme] = useState(themeOnScreen);
  useWatchEffect(() => {
    // The mode and the style are classes on the root, a color theme is variables written on it.
    const observer = new MutationObserver(() => setTheme(themeOnScreen()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
    return () => observer.disconnect();
  }, []);
  return useMemo(() => {
    const tokens = JSON.parse(theme) as Record<string, string>;
    return readsOnFill((name) => tokens[name] ?? "");
  }, [theme]);
}
