// A presentation fetched and parsed on the device: the fetch, the size cap, the stall limit and the worker's
// budget are the ones every preview shares (filePreview/useFilePreview); this file says how a deck parses. The
// URL below must stay a static literal for Vite to bundle the worker.
import { startParse, useFilePreview, type PreviewState } from "../filePreview/useFilePreview";
import type { DeckPreviewData } from "./model";

export type DeckPreviewState = PreviewState<DeckPreviewData>;

const start = startParse<DeckPreviewData>(
  () => new Worker(new URL("./deckPreview.worker.ts", import.meta.url), { type: "module" }),
  async () => {
    const { parseDeckPreview, failureOf } = await import("./parse");
    return { parse: parseDeckPreview, failureOf };
  },
);

/** `url` is null while the caller has none yet; `size` refuses a file past the cap unfetched; `attempt` re-runs a failed read. */
export function useDeckPreview(url: string | null, name: string, size?: number, attempt = 0): DeckPreviewState {
  return useFilePreview(start, url, name, size, attempt);
}
