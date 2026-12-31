import { describe, expect, test } from "bun:test";
import { isSheetPreviewable } from "./kind";
import { PREVIEW_MAX_FILE_BYTES } from "../filePreview/limits";

describe("which files open as a grid", () => {
  test("workbooks, csv and tsv do, whatever the media type says", () => {
    expect(isSheetPreviewable("a.xlsx")).toBe(true);
    expect(isSheetPreviewable("a.csv")).toBe(true);
    expect(isSheetPreviewable("a.tsv")).toBe(true);
    expect(isSheetPreviewable("download", "text/csv")).toBe(true);
    expect(isSheetPreviewable("a.xls")).toBe(false);
    expect(isSheetPreviewable("notes.txt", "text/plain")).toBe(false);
  });

  test("a delimited file past the size cap stays text, which shows its start; a workbook past it stays the preview's too-large card", () => {
    expect(isSheetPreviewable("big.csv", "text/csv", PREVIEW_MAX_FILE_BYTES + 1)).toBe(false);
    expect(isSheetPreviewable("ok.csv", "text/csv", PREVIEW_MAX_FILE_BYTES)).toBe(true);
    expect(isSheetPreviewable("big.xlsx", undefined, PREVIEW_MAX_FILE_BYTES + 1)).toBe(true);
  });
});
