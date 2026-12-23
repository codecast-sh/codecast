// Which files get a presentation preview. The callers sit in the main bundle and ask this before the reader loads.
// Run: bun test components/deckPreview/kind.test.ts
import { expect, test } from "bun:test";
import { isDeckPreviewable, isPptxName } from "./kind";

const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

test("a .pptx is previewable by its name, in any case, with or without a media type", () => {
  expect(isDeckPreviewable("deck.pptx")).toBe(true);
  expect(isDeckPreviewable("DECK.PPTX", "application/octet-stream")).toBe(true);
  expect(isPptxName("a.b.pptx")).toBe(true);
});

test("a file with the PowerPoint media type is previewable whatever it is called", () => {
  expect(isDeckPreviewable("deck", PPTX)).toBe(true);
});

test("an old .ppt, a slideshow, a template, a document and a name that only contains pptx are not", () => {
  expect(isDeckPreviewable("old.ppt", "application/vnd.ms-powerpoint")).toBe(false);
  expect(isDeckPreviewable("show.ppsx")).toBe(false);
  expect(isDeckPreviewable("theme.potx")).toBe(false);
  expect(isDeckPreviewable("letter.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toBe(false);
  expect(isDeckPreviewable("pptx")).toBe(false);
  expect(isDeckPreviewable("a.pptx.txt")).toBe(false);
});
