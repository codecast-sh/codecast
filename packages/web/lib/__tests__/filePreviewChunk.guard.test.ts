import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { WEB, rel, walk } from "../../test-helpers/importGraph";

// The spreadsheet preview never joins the main bundle (issue 516). The reader
// (components/sheets/importFile), the grid, the parser and the worker load
// behind `import()` from LazySheetPreview when a preview opens. The app's
// entry and boot may reach only kind.ts (which says which files open) and
// LazySheetPreview.tsx (the door), whatever else the callers import.

const HEAVY = [
  "components/sheetPreview/SheetPreview.tsx",
  "components/sheetPreview/SheetPreviewGrid.tsx",
  "components/sheetPreview/parse.ts",
  "components/sheetPreview/useSheetPreview.ts",
  "components/sheetPreview/sheetPreview.worker.ts",
  "components/sheets/importFile.ts",
];

describe("the spreadsheet preview stays out of the main bundle", () => {
  for (const entry of ["src/main.tsx", "src/boot.tsx"]) {
    test(`${entry} reaches none of the reader, the grid or the worker`, () => {
      const reached = new Map([...walk(join(WEB, entry))].map(([file, chain]) => [rel(file), chain]));
      const leaks = HEAVY.filter((p) => reached.has(p)).map((p) => reached.get(p)!.join(" -> "));
      expect(leaks).toEqual([]);
    }, 120_000);
  }

  test("the walker sees the reader (a self check: the worker and the preview reach what they load)", () => {
    expect([...walk(join(WEB, "components/sheetPreview/sheetPreview.worker.ts")).keys()].map(rel)).toContain("components/sheets/importFile.ts");
    expect([...walk(join(WEB, "components/sheetPreview/SheetPreview.tsx")).keys()].map(rel)).toContain("components/sheetPreview/SheetPreviewGrid.tsx");
  }, 120_000);

  test("the reader and the worker take no sheet engine with them", () => {
    const reached = [...walk(join(WEB, "components/sheetPreview/sheetPreview.worker.ts")).keys()].map(rel);
    expect(reached.filter((p) => /^components\/(sheets\/(exportFile|sheetCore|SheetView)|live\/)/.test(p))).toEqual([]);
  }, 120_000);

  test("the callers reach only the door", () => {
    for (const caller of ["components/tools/SentFileBlock.tsx", "components/vault/VaultFileView.tsx"]) {
      const reached = [...walk(join(WEB, caller)).keys()].map(rel);
      expect(reached).toContain("components/sheetPreview/LazySheetPreview.tsx");
      expect(reached.filter((p) => HEAVY.includes(p))).toEqual([]);
    }
  }, 120_000);
});
