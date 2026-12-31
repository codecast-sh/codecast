import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { WEB, rel, walk } from "../../test-helpers/importGraph";

// The file previews (spreadsheet, document, presentation) never join the main bundle (issue
// 516). Each one's reader, page and worker load behind `import()` from its Lazy
// door when a preview opens. The app's entry and boot may reach only a kind's
// `kind.ts` (which says which files open), its Lazy door, and the Download button,
// whatever else the callers import.

/** What both previews load when they open: the shared fetch, the worker's side, the zip reader. */
const SHARED_HEAVY = [
  "components/filePreview/useFilePreview.ts",
  "components/filePreview/serveWorker.ts",
  "components/filePreview/PreviewStates.tsx",
  "components/filePreview/failureOf.ts",
  "components/filePreview/unescape.ts",
  "components/filePreview/pace.ts",
  "components/sheets/xlsxZip.ts",
];

const KINDS = [
  {
    name: "spreadsheet",
    door: "components/sheetPreview/LazySheetPreview.tsx",
    worker: "components/sheetPreview/sheetPreview.worker.ts",
    preview: "components/sheetPreview/SheetPreview.tsx",
    heavy: [
      "components/sheetPreview/SheetPreview.tsx",
      "components/sheetPreview/SheetPreviewGrid.tsx",
      "components/sheetPreview/parse.ts",
      "components/sheetPreview/useSheetPreview.ts",
      "components/sheetPreview/sheetPreview.worker.ts",
      "components/sheets/importFile.ts",
    ],
    /** A file the reader reaches that proves the walker sees the reader. */
    reads: ["components/sheets/importFile.ts", "components/sheetPreview/SheetPreviewGrid.tsx"],
  },
  {
    name: "document",
    door: "components/docPreview/LazyDocPreview.tsx",
    worker: "components/docPreview/docPreview.worker.ts",
    preview: "components/docPreview/DocPreview.tsx",
    heavy: [
      "components/docPreview/DocPreview.tsx",
      "components/docPreview/DocBlocks.tsx",
      "components/docPreview/parse.ts",
      "components/docPreview/body.ts",
      "components/filePreview/xml.ts",
      "components/docPreview/useDocPreview.ts",
      "components/docPreview/docPreview.worker.ts",
    ],
    reads: ["components/docPreview/body.ts", "components/docPreview/DocBlocks.tsx"],
  },
  {
    name: "presentation",
    door: "components/deckPreview/LazyDeckPreview.tsx",
    worker: "components/deckPreview/deckPreview.worker.ts",
    preview: "components/deckPreview/DeckPreview.tsx",
    heavy: [
      "components/deckPreview/DeckPreview.tsx",
      "components/deckPreview/DeckSlides.tsx",
      "components/deckPreview/SlideView.tsx",
      "components/deckPreview/slideStyle.ts",
      "components/deckPreview/parse.ts",
      "components/deckPreview/shapes.ts",
      "components/deckPreview/useDeckPreview.ts",
      "components/deckPreview/deckPreview.worker.ts",
      "components/filePreview/xml.ts",
      "components/filePreview/parts.ts",
      "components/filePreview/images.ts",
      "components/filePreview/walk.ts",
    ],
    reads: ["components/deckPreview/shapes.ts", "components/deckPreview/SlideView.tsx"],
  },
];

const CALLERS = ["components/tools/SentFileBlock.tsx", "components/vault/VaultFileView.tsx"];

for (const kind of KINDS) {
  describe(`the ${kind.name} preview stays out of the main bundle`, () => {
    const heavy = [...kind.heavy, ...SHARED_HEAVY];
    for (const entry of ["src/main.tsx", "src/boot.tsx"]) {
      test(`${entry} reaches none of the reader, the page or the worker`, () => {
        const reached = new Map([...walk(join(WEB, entry))].map(([file, chain]) => [rel(file), chain]));
        const leaks = heavy.filter((p) => reached.has(p)).map((p) => reached.get(p)!.join(" -> "));
        expect(leaks).toEqual([]);
      }, 120_000);
    }

    test("the walker sees the reader (a self check: the worker and the preview reach what they load)", () => {
      expect([...walk(join(WEB, kind.worker)).keys()].map(rel)).toContain(kind.reads[0]);
      expect([...walk(join(WEB, kind.preview)).keys()].map(rel)).toContain(kind.reads[1]);
    }, 120_000);

    test("the reader and the worker take no sheet engine with them", () => {
      const reached = [...walk(join(WEB, kind.worker)).keys()].map(rel);
      expect(reached.filter((p) => /^components\/(sheets\/(exportFile|sheetCore|SheetView)|live\/)/.test(p))).toEqual([]);
    }, 120_000);

    test("the callers reach only the door", () => {
      for (const caller of CALLERS) {
        const reached = [...walk(join(WEB, caller)).keys()].map(rel);
        expect(reached).toContain(kind.door);
        expect(reached.filter((p) => heavy.includes(p))).toEqual([]);
      }
    }, 120_000);
  });
}

const SPLIT = [
  { name: "document", dir: "components/docPreview", worker: "docPreview.worker.ts", page: "DocPreview.tsx", readers: ["parse.ts", "body.ts"] },
  { name: "presentation", dir: "components/deckPreview", worker: "deckPreview.worker.ts", page: "DeckPreview.tsx", readers: ["parse.ts", "shapes.ts"] },
];

for (const { name, dir, worker: workerFile, page: pageFile, readers } of SPLIT) {
  describe(`the ${name} worker draws nothing`, () => {
    test("it reaches no React component, and the page reaches no reader", () => {
      const worker = [...walk(join(WEB, dir, workerFile)).keys()].map(rel);
      expect(worker.filter((p) => p.endsWith(".tsx"))).toEqual([]);
      const page = [...walk(join(WEB, dir, pageFile)).keys()].map(rel);
      expect(page.filter((p) => [...readers.map((r) => `${dir}/${r}`), "components/filePreview/xml.ts", `${dir}/${workerFile}`].includes(p))).toEqual([]);
    }, 120_000);
  });
}
