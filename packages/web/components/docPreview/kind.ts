// Which files the document preview opens. Callers in the main bundle ask this
// before they load the reader, and asking must not pull the reader in: this file
// imports nothing.
const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export function isDocxName(name: string): boolean {
  return /\.docx$/i.test(name);
}

/** Whether the preview can open a file by its name or media type. A document past the size cap still gets the preview's own "too large" card with Download, as a workbook does. */
export function isDocPreviewable(name: string, mediaType?: string): boolean {
  return isDocxName(name) || mediaType === DOCX_TYPE;
}
