import { expect, test } from "bun:test";
import kitJs from "./decision-kit.js" with { type: "text" };
import { mendDecisionKit } from "../render/pageTheme";

// The kit's own label placement, run over boxes at the fractional positions a browser reports. A pass that goes
// round 1000 times is the endless loop that froze every window showing such a timeline.
function placer(source: string) {
  const from = source.indexOf("function place(box, side)");
  const body = source.slice(from, source.indexOf("return s;", from) + "return s;".length) + "}";
  const capped = body.replace("while (moved) {", "var turns = 0; while (moved) { if (++turns > 1000) throw new Error('endless');");
  return new Function("placed", "GAP", "top", "bottom", `${capped}; return place;`) as (
    placed: { up: any[]; down: any[] }, GAP: number, top: number, bottom: number) => (box: any, side: "up" | "down") => number;
}

function endless(source: string): number {
  const make = placer(source);
  let seed = 7, stuck = 0;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 20_000; i++) {
    const side = i % 2 ? "up" : "down", placed = { up: [] as any[], down: [] as any[] };
    const place = make(placed, 4, 0, 0);
    try {
      for (let k = 0; k < 3; k++) {
        const top = 20 + rnd() * 60, box = { left: 0, right: 100, top, bottom: top + 16 + rnd() * 30 };
        place(box, side);
      }
    } catch { stuck++; continue; }
    // Every label still clears the ones before it.
    const [a, b, c] = placed[side];
    for (const [x, y] of [[a, b], [a, c], [b, c]]) expect(x.bottom <= y.top - 3.99 || y.bottom <= x.top - 3.99).toBe(true);
  }
  return stuck;
}

const OLD = (kitJs as unknown as string).replace(/var out = (dir < 0[^;]+);\s*if \(out > s\) \{ s = out; moved = true; \}/, "s = $1;\n            moved = true;");

test("a timeline's labels always finish placing, clear of each other", () => {
  expect(endless(kitJs as unknown as string)).toBe(0);
});

test("a page published with the earlier kit is mended, and nothing else in a page changes", () => {
  expect(OLD).not.toBe(kitJs as unknown as string);
  expect(endless(OLD)).toBeGreaterThan(0);
  expect(endless(mendDecisionKit(OLD))).toBe(0);
  const plain = "<script>s = 1; moved = true;</script>";
  expect(mendDecisionKit(plain)).toBe(plain);
});
