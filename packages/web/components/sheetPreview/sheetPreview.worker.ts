// Parses a spreadsheet off the main thread. A file is hostile input: a workbook
// can be a few KB that inflate to gigabytes of XML, and reading it must never
// freeze the tab, so the work happens here and a timeout in the hook can end
// it. The URL in useSheetPreview must stay a static literal for Vite to bundle
// this file as a worker.
import { failureOf, parseSheetPreview, type SheetPreviewData, type SheetPreviewFailure } from "./parse";

export type SheetPreviewRequest = { id: number; bytes: Uint8Array; name: string };
export type SheetPreviewResponse =
  | { id: number; ok: true; data: SheetPreviewData }
  | { id: number; ok: false; failure: SheetPreviewFailure };

self.onmessage = (event: MessageEvent<SheetPreviewRequest>) => {
  const { id, bytes, name } = event.data;
  parseSheetPreview(bytes, name).then(
    (data) => (self as unknown as Worker).postMessage({ id, ok: true, data } satisfies SheetPreviewResponse),
    (e) => (self as unknown as Worker).postMessage({ id, ok: false, failure: failureOf(e) } satisfies SheetPreviewResponse),
  );
};
