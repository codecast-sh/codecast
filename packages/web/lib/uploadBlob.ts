// One way to put bytes in convex storage.
//
// `images.generateUploadUrl` is the generic authenticated upload grant despite
// its name (the CLI's vault route already leans on that), and the dance after
// it is always the same three lines: mint the URL, POST the bytes, read back
// the storage id. Anything that then references those bytes — a chat
// attachment, a walkie recording — carries that id.
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { saysSignedOut, signInOutcome } from "./signInRenewal";
import { rememberUploadedImage } from "./uploadedImages";

const api = _api as any;

type UploadHandle = { mutation: (fn: any, args: any) => Promise<any> };

// A transient failure (a dropped connection, a busy backend answering 5xx)
// gets a few more tries with a short backoff; a refusal (4xx) does not, since
// the same bytes would be refused again.
const UPLOAD_ATTEMPTS = 3;
const UPLOAD_BACKOFF_MS = 1000;
// A server that goes on refusing a sign-in it renewed is not worth waiting on again.
const MAX_RENEWALS = 3;
const retryable = (status: number) => status >= 500 || status === 408 || status === 429;

/**
 * Upload a blob and return its storage id, or null if the upload failed.
 * Never throws: a caller decides what a missing id means (a voice note without
 * audio is still its transcript; an image without bytes is nothing).
 *
 * Refused because the sign-in is gone, it waits for the renewal and goes on.
 * When the sign-in is over it never settles: the window is being signed out,
 * and the picture is kept for the person's next sign-in (store/keptInput.ts).
 */
export async function uploadBlobToStorage(
  convex: UploadHandle,
  blob: Blob,
  contentType?: string,
  attempts: number = UPLOAD_ATTEMPTS,
): Promise<string | null> {
  let renewals = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      const uploadUrl = await convex.mutation(api.images.generateUploadUrl, {});
      const res = await fetch(uploadUrl, {
        method: "POST",
        headers: { "Content-Type": contentType || blob.type || "application/octet-stream" },
        body: blob,
      });
      if (res.ok) {
        const { storageId } = await res.json();
        if (storageId) rememberUploadedImage(storageId, blob);
        return storageId ?? null;
      }
      if (!retryable(res.status)) return null;
    } catch (error) {
      if (saysSignedOut(error) && renewals++ < MAX_RENEWALS) {
        const outcome = await signInOutcome();
        if (outcome === "ended") return new Promise(() => {});
        if (outcome === "renewed") { attempt--; continue; }
      }
      // network failure: retry below
    }
    if (attempt >= attempts) return null;
    await new Promise((r) => setTimeout(r, UPLOAD_BACKOFF_MS * attempt));
  }
}
