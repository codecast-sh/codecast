// Which files the spreadsheet preview opens. It imports only the plain
// numbers in limits.ts on purpose: callers in the main bundle ask this before
// they load the reader, and asking must not pull the reader in.
import { PREVIEW_MAX_FILE_BYTES } from "../filePreview/limits";

export function isWorkbookName(name: string): boolean {
  return /\.xlsx$/i.test(name);
}

/**
 * Whether the preview can open a file by its name or media type (xlsx, csv,
 * tsv). A delimited file past the size cap is not a grid, but it is still
 * text, so it stays with the text preview that shows its start; a workbook past
 * it gets the preview's own "too large" card with Download.
 */
export function isSheetPreviewable(name: string, mediaType?: string, size?: number): boolean {
  const workbook = /\.xlsx$/i.test(name) || mediaType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (workbook) return true;
  const delimited = /\.(csv|tsv)$/i.test(name) || mediaType === "text/csv" || mediaType === "text/tab-separated-values";
  return delimited && !(size !== undefined && size > PREVIEW_MAX_FILE_BYTES);
}
