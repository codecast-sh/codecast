import { toast } from "sonner";
import { hasPaneHost, normalizeUrl } from "./browserPane";
import { openBrowserPane, stageHasRoom } from "./stage";

/** The address a beside pane can frame for this image: an http(s) one. A
 *  `data:` or `blob:` picture has none, so it can only be shown in place. */
export function imageBesideUrl(src: string): string | null {
  return /^https?:\/\//i.test(src) ? normalizeUrl(src) : null;
}

/**
 * Show an image full size in a pane beside the conversation, through the same
 * browser pane a published page's "Open beside your work" uses, so nothing
 * covers the transcript or the composer. Returns false, after saying why,
 * when it could not: the caller then shows the image in its lightbox, so the
 * press always shows the picture.
 */
export function openImageBeside(src: string): boolean {
  const url = imageBesideUrl(src);
  if (!url) {
    toast.message("This image has no web address to open beside, so it opens here");
    return false;
  }
  // Checked first: with no room, openBrowserPane would replace the
  // conversation itself with the image.
  if (!hasPaneHost() && !stageHasRoom()) {
    toast.message("No room beside this conversation: close a pane first");
    return false;
  }
  return openBrowserPane({ kind: "url", url });
}
