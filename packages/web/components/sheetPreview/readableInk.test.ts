// The color a filled cell's text gets, in every theme codecast ships and in
// both modes: whatever pair a file's colors land on, what is drawn reads.
import { describe, expect, test } from "bun:test";
import type { PaletteColor } from "@codecast/shared/artifacts/sheets";
import { contrast, mixHex } from "../../lib/contrast";
import { BUILTIN_THEMES } from "../../lib/theme/builtinThemes";
import { themeVars } from "../../lib/theme/themeVars";
import { PALETTE_HEX } from "../sheets/paletteHex";
import { FILL_PCT, readsOnFill } from "./readableInk";

const PALETTE = Object.keys(PALETTE_HEX) as PaletteColor[];
const VAR = (c: PaletteColor) => (c === "gray" ? "--sol-text-muted" : `--sol-${c}`);

describe("text on a filled cell", () => {
  const modes = BUILTIN_THEMES.flatMap((t) => (["light", "dark"] as const).filter((m) => t[m]).map((m) => ({ name: `${t.id} ${m}`, vars: themeVars(t[m], m) })));

  test("the page's text color reads on every fill of every theme, so falling back to it is always an answer", () => {
    const bad = modes.flatMap(({ name, vars }) => PALETTE.filter((fill) => contrast(vars["--sol-text"], mixHex(vars[VAR(fill)], FILL_PCT, vars["--sol-bg"])) < 4.5).map((fill) => `${name}: ${fill}`));
    expect(modes.length).toBeGreaterThan(5);
    expect(bad).toEqual([]);
  });

  test("the pairs in the screenshots: mauve on plum and red on red do not read, green on green does", () => {
    const fjord = BUILTIN_THEMES.find((t) => t.id === "fjord")!;
    const dark = readsOnFill((name) => themeVars(fjord.dark, "dark")[name] ?? "");
    expect(dark("magenta", "violet")).toBe(false);
    expect(dark("violet", "violet")).toBe(false);
    expect(dark("red", "red")).toBe(false);
    expect(dark("green", "green")).toBe(true);
  });

  test("a theme color that is not a hex cannot be measured, so it counts as unreadable", () => {
    expect(readsOnFill((name) => (name === "--sol-blue" ? "oklch(0.7 0.1 250)" : "#ffffff"))("blue", "red")).toBe(false);
    expect(readsOnFill(() => "")("blue", "red")).toBe(false);
  });
});
