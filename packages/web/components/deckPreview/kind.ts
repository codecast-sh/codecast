// Which files the presentation preview opens. Callers in the main bundle ask this
// before they load the reader, and asking must not pull the reader in: this file
// imports nothing.
const PPTX_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

export function isPptxName(name: string): boolean {
  return /\.pptx$/i.test(name);
}

/** Whether the preview can open a file by its name or media type. A deck past the size cap still gets the preview's own "too large" card with Download. */
export function isDeckPreviewable(name: string, mediaType?: string): boolean {
  return isPptxName(name) || mediaType === PPTX_TYPE;
}
