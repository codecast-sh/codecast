// A document fetched and parsed on the device: the fetch, the size cap, the stall limit and the
// worker's budget are the ones every preview shares (filePreview/useFilePreview); this file says how
// a document parses. The URL below must stay a static literal for Vite to bundle the worker.
import { startParse, useFilePreview, type PreviewState } from "../filePreview/useFilePreview";
import type { DocPreviewData } from "./model";

export type DocPreviewState = PreviewState<DocPreviewData>;

const start = startParse<DocPreviewData>(
  () => new Worker(new URL("./docPreview.worker.ts", import.meta.url), { type: "module" }),
  async () => {
    const { parseDocPreview, failureOf } = await import("./parse");
    return { parse: parseDocPreview, failureOf };
  },
);

/** `url` is null while the caller has none yet; `size` refuses a file past the cap unfetched; `attempt` re-runs a failed read. */
export function useDocPreview(url: string | null, name: string, size?: number, attempt = 0): DocPreviewState {
  return useFilePreview(start, url, name, size, attempt);
}
