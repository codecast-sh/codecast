// Which files get a Word preview. The callers sit in the main bundle and ask this before the reader loads.
// Run: bun test components/docPreview/kind.test.ts
import { expect, test } from "bun:test";
import { isDocPreviewable, isDocxName } from "./kind";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

test("a .docx is previewable by its name, in any case, with or without a media type", () => {
  expect(isDocPreviewable("report.docx")).toBe(true);
  expect(isDocPreviewable("REPORT.DOCX", "application/octet-stream")).toBe(true);
  expect(isDocxName("a.b.docx")).toBe(true);
});

test("a file with the Word media type is previewable whatever it is called", () => {
  expect(isDocPreviewable("report", DOCX)).toBe(true);
});

test("an old .doc, a workbook, a template and a name that only contains docx are not", () => {
  expect(isDocPreviewable("old.doc", "application/msword")).toBe(false);
  expect(isDocPreviewable("budget.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")).toBe(false);
  expect(isDocPreviewable("letter.dotx")).toBe(false);
  expect(isDocPreviewable("docx")).toBe(false);
  expect(isDocPreviewable("a.docx.txt")).toBe(false);
});
