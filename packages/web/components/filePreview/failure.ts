// Why a preview failed, in words a person can act on. Every kind of preview
// (spreadsheet, document) fails the same few ways and says so the same way; the
// file's own words never reach the screen.
import { formatFileSize } from "@codecast/shared/files";

/** `code` tells a file we refused from one we could not read. `limitBytes` is the file size it went past; a file can also be too large in what it unpacks to, which names none. */
export type PreviewFailure = { message: string; code: "encrypted" | "too-large" | "timeout" | "download" | "invalid"; limitBytes?: number };

type Translate = (message: string, values?: Record<string, string>) => string;

/** What a failed preview says, by what went wrong. `noun` is what a protected file is called. */
export function failureText(t: Translate, { code, limitBytes }: Pick<PreviewFailure, "code" | "limitBytes">, noun: "workbook" | "document" | "presentation" = "workbook"): string {
  if (code === "encrypted") return noun === "document" ? t("This document is password protected") : noun === "presentation" ? t("This presentation is password protected") : t("This workbook is password protected");
  if (code === "too-large") return limitBytes ? t("Too large to preview (over {size})", { size: formatFileSize(limitBytes) }) : t("Too large to preview");
  if (code === "timeout") return t("Took too long to open");
  if (code === "download") return t("Couldn't load this file");
  return t("Can't read this file");
}

/** The failures another try can change: the file itself is not what went wrong. */
export const canRetry = ({ code }: Pick<PreviewFailure, "code">): boolean => code === "download" || code === "timeout";
