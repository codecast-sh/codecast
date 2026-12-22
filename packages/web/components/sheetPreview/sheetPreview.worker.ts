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

const send = (message: SheetPreviewResponse) => (self as unknown as Worker).postMessage(message);

self.onmessage = (event: MessageEvent<SheetPreviewRequest>) => {
  const { id, bytes, name } = event.data;
  parseSheetPreview(bytes, name).then(
    (data) => {
      // A result the browser cannot copy out (too big, however it got that way) is a failure to read, not a hang.
      try {
        send({ id, ok: true, data });
      } catch {
        send({ id, ok: false, failure: failureOf(new Error("unsendable")) });
      }
    },
    (e) => send({ id, ok: false, failure: failureOf(e) }),
  );
};
