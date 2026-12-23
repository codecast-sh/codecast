// Which files the spreadsheet preview opens. It imports only the plain
// numbers in limits.ts on purpose: callers in the main bundle ask this before
// they load the reader, and asking must not pull the reader in.
import { formatFileSize } from "@codecast/shared/files";
import { SHEET_PREVIEW_MAX_FILE_BYTES } from "./limits";
import type { SheetPreviewFailure } from "./parse";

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
  return delimited && !(size !== undefined && size > SHEET_PREVIEW_MAX_FILE_BYTES);
}

type Translate = (message: string, values?: Record<string, string>) => string;

/** What a failed preview says, by what went wrong; the file's own words never reach the screen. */
export function failureText(t: Translate, { code, limitBytes }: Pick<SheetPreviewFailure, "code" | "limitBytes">): string {
  if (code === "encrypted") return t("This workbook is password protected");
  if (code === "too-large") return limitBytes ? t("Too large to preview (over {size})", { size: formatFileSize(limitBytes) }) : t("Too large to preview");
  if (code === "timeout") return t("Took too long to open");
  if (code === "download") return t("Couldn't load this file");
  return t("Can't read this file");
}

/** The failures another try can change: the file itself is not what went wrong. */
export const canRetry = ({ code }: Pick<SheetPreviewFailure, "code">): boolean => code === "download" || code === "timeout";
