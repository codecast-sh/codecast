import { useRef, useState } from "react";
import { canKeepPages, heldPageBody, loadPageBody } from "../lib/pageBodies";
import { pageConfirmed } from "../lib/pageConfirmed";
import { useWatchEffect } from "./useWatchEffect";

// Reading a kept page takes a few milliseconds, and the server's word that it is still open, when this window does not
// hold it yet, one round trip. Past this the page starts loading where it is served, and the kept body still takes over
// if it comes first.
const READ_MS = 800;

/** The kept body of a page version (lib/pageBodies): undefined while it is read, null when there is none to draw.
 *  `shown` says the page is already on screen, and is then left alone. */
export function usePageBody(slug: string, version: number | undefined, shown: () => boolean): string | null | undefined {
  const key = version ? `${slug}#${version}` : null;
  const [read, setRead] = useState<{ key: string; body: string | null } | null>(() => {
    const body = version ? heldPageBody(slug, version) : undefined;
    return key && body ? { key, body } : null;
  });
  const shownRef = useRef(shown);
  shownRef.current = shown;
  useWatchEffect(() => {
    if (!version || !key || !canKeepPages() || read?.key === key) return;
    const waiting = new AbortController();
    const timer = setTimeout(() => setRead({ key, body: null }), READ_MS);
    void pageConfirmed(slug, waiting.signal).then((open) => (open ? loadPageBody(slug, version) : null)).then((body) => {
      if (waiting.signal.aborted) return;
      clearTimeout(timer);
      setRead((had) => (had?.key === key && (!body || shownRef.current()) ? had : { key, body }));
    });
    return () => { waiting.abort(); clearTimeout(timer); };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!key || !canKeepPages()) return null;
  return read?.key === key ? read.body : undefined;
}
