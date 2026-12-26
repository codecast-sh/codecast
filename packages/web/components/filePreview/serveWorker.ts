// The worker side of a preview: answers one request and ends. A file is hostile
// input, so every kind parses off the main thread, and a worker that has
// answered closes itself rather than waiting to be terminated.
import type { PreviewFailure } from "./failure";
import type { PreviewRequest, PreviewResponse } from "./useFilePreview";

/** `transfer` names the buffers of an answer that should move rather than copy (a document's images). */
export function serveParse<T>(parse: (bytes: Uint8Array, name: string) => Promise<T>, failureOf: (e: unknown) => PreviewFailure, transfer?: (data: T) => ArrayBuffer[]): void {
  const scope = self as unknown as Worker & { close?: () => void };
  const send = (message: PreviewResponse<T>, buffers: ArrayBuffer[] = []) => {
    scope.postMessage(message, buffers);
    scope.close?.();
  };
  self.onmessage = (event: MessageEvent<PreviewRequest>) => {
    const { id, bytes, name } = event.data;
    parse(bytes, name).then(
      (data) => {
        // A result the browser cannot copy out (too big, however it got that way) is a failure to read, not a hang.
        try {
          send({ id, ok: true, data }, transfer ? [...new Set(transfer(data))] : []);
        } catch {
          send({ id, ok: false, failure: failureOf(new Error("unsendable")) });
        }
      },
      (e) => send({ id, ok: false, failure: failureOf(e) }),
    );
  };
}
