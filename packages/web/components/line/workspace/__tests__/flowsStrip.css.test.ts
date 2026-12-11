import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// ct-108981: the figures strip under a Flows page's title read as one line of
// plain text, and clicks between its figures did nothing (a replay showed three
// such clicks, then the person left Flows). Each figure is a link (FlowsStrip in
// FlowsSections.tsx); this holds the two rules that decide whether it looks like
// one and whether the space between them is dead:
//   - at rest (no hover), a figure has an edge: a background, a border or an underline;
//   - neighbours sit at most 4px apart, so a click along a row lands on a figure.
// jsdom cannot lay out a row, so this reads the stylesheet the strip draws from.

const css = readFileSync(join(import.meta.dir, "..", "flowsSections.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Declarations of every top-level rule whose selector is exactly `selector`, later rules winning. */
function rule(selector: string): Record<string, string> {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const out: Record<string, string> = {};
  for (const m of css.matchAll(new RegExp(`(?:^|\\n|\\})\\s*${esc}\\s*\\{([^}]*)\\}`, "g"))) {
    for (const decl of m[1].split(";")) {
      const i = decl.indexOf(":");
      if (i > 0) out[decl.slice(0, i).trim()] = decl.slice(i + 1).trim();
    }
  }
  return out;
}

const px = (v: string | undefined) => (v == null ? 0 : /^0(px)?$/.test(v) ? 0 : Number(v.match(/^([\d.]+)px$/)?.[1] ?? NaN));

describe("Flows figures strip (ct-108981)", () => {
  test("a figure looks like something to press before any hover", () => {
    const fig = rule(".fs-fig");
    const hasFill = !!fig.background || !!fig["background-color"];
    const hasBorder = (!!fig.border && !/^(none|0)\b/.test(fig.border)) || !!fig["box-shadow"] || !!fig.outline;
    const underlined = !!fig["text-decoration"] && !/^none\b/.test(fig["text-decoration"]);
    expect({ resting: fig, looksPressable: hasFill || hasBorder || underlined }).toMatchObject({ looksPressable: true });
  });

  test("the space between neighbouring figures is at most 4px, so clicks along a row land on a figure", () => {
    const strip = rule(".fs-strip");
    const gap = strip["column-gap"] ?? strip.gap?.split(/\s+/).at(-1);
    const fig = rule(".fs-fig");
    // A figure's own horizontal margin adds to the dead space between it and its neighbour.
    const margin = fig.margin?.split(/\s+/) ?? [];
    const marginX = margin.length >= 2 ? px(margin[1]) * 2 : margin.length === 1 ? px(margin[0]) * 2 : px(fig["margin-left"]) + px(fig["margin-right"]);
    expect(px(gap) + marginX).toBeLessThanOrEqual(4);
  });
});
