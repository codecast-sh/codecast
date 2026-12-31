// A table cell filled with more than a color is drawn in one, or without its fill, and the page says so.
// Run: bun test components/deckPreview/__tests__/readTableFills.test.ts
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import type { DeckPreviewData } from "../model";
import { parseDeckPreview } from "../parse";
import { deckOf, solid, table, tc, tr } from "./deckFixture";

setDefaultTimeout(60_000);
const read = (shapes: string): Promise<DeckPreviewData> => parseDeckPreview(deckOf({ slides: [shapes] }), "a.pptx");
const blip = (rid: string) => `<a:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>`;
const gradient = '<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill>';

describe("a table cell filled with more than a color", () => {
  const cells = (...row: string[]) => table([0, 0, 200, 100], [100, 100], [tr(row)]);
  const cellFills = (d: DeckPreviewData) => d.slides[0].shapes.flatMap((s) => (s.k === "tbl" ? s.rows.flatMap((r) => r.cells.map((c) => c.fill)) : []));

  test("a gradient is its first color, and the page says it is plainer", async () => {
    const d = await read(cells(tc("a", "", gradient), tc("b", "", solid("00FF00"))));
    expect(cellFills(d)).toEqual(["#ff0000", "#00ff00"]);
    expect({ left: d.left, simpler: d.simpler }).toEqual({ left: [], simpler: true });
  });

  test("a picture is left out, and the page says so", async () => {
    const d = await read(cells(tc("a", "", blip("rIdC")), tc("b")));
    const [filled, plain] = cellFills(d);
    expect(filled).toBe(plain);
    expect(d.left).toEqual(["images"]);
  });

  test("a cell under another one's span is not drawn, and nothing is said of its fill", async () => {
    const d = await read(cells(tc("a", 'gridSpan="2"'), tc("", 'hMerge="1"', gradient)) + cells(tc("a", 'gridSpan="2"'), tc("", 'hMerge="1"', blip("rIdC"))));
    expect({ left: d.left, simpler: d.simpler }).toEqual({ left: [], simpler: undefined });
  });
});
