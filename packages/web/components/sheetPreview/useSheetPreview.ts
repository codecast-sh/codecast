// A spreadsheet fetched and parsed on the device: the fetch, the size cap, the stall limit and the
// worker's budget are the ones every preview shares (filePreview/useFilePreview); this file says how
// a sheet parses. The URL below must stay a static literal for Vite to bundle the worker.
import { startParse, useFilePreview, type PreviewState } from "../filePreview/useFilePreview";
import type { SheetPreviewData } from "./parse";

export type SheetPreviewState = PreviewState<SheetPreviewData>;

const start = startParse<SheetPreviewData>(
  () => new Worker(new URL("./sheetPreview.worker.ts", import.meta.url), { type: "module" }),
  async () => {
    const { parseSheetPreview, failureOf } = await import("./parse");
    return { parse: parseSheetPreview, failureOf };
  },
);

/** `url` is null while the caller has none yet; `size` refuses a file past the cap unfetched; `attempt` re-runs a failed read. */
export function useSheetPreview(url: string | null, name: string, size?: number, attempt = 0): SheetPreviewState {
  return useFilePreview(start, url, name, size, attempt);
}
