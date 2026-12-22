// Which files the spreadsheet preview opens. No imports on purpose: callers in
// the main bundle ask this before they load the reader, and asking must not
// pull the reader in.

export function isWorkbookName(name: string): boolean {
  return /\.xlsx$/i.test(name);
}

/** Whether the preview can open a file by its name or media type (xlsx, csv, tsv). */
export function isSheetPreviewable(name: string, mediaType?: string): boolean {
  if (/\.(csv|tsv|xlsx)$/i.test(name)) return true;
  return mediaType === "text/csv" || mediaType === "text/tab-separated-values" || mediaType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
}

type Translate = (message: string) => string;

/** What a failed preview says, by what went wrong; the file's own words never reach the screen. */
export function failureText(t: Translate, code: "encrypted" | "too-large" | "invalid"): string {
  if (code === "encrypted") return t("This workbook is password protected");
  if (code === "too-large") return t("Too large to preview");
  return t("Can't read this file");
}
