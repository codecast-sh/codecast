import { useState } from "react";
import { canKeepPages, heldPageBody, loadPageBody } from "../lib/pageBodies";
import { pageConfirmed } from "../lib/pageConfirmed";
import { useWatchEffect } from "./useWatchEffect";

// Reading a kept page takes a few milliseconds, and the server's word that it is still open, when this window does not
// hold it yet, one round trip. Past this the page is framed where it is served.
const READ_MS = 800;

/** The kept body of a page version (lib/pageBodies): undefined while it is read, null when there is none to draw. */
export function usePageBody(slug: string, version: number | undefined): string | null | undefined {
  const key = version ? `${slug}#${version}` : null;
  const [read, setRead] = useState<{ key: string; body: string | null } | null>(() => {
    const body = version ? heldPageBody(slug, version) : undefined;
    return key && body ? { key, body } : null;
  });
  const settled = !key || !canKeepPages() || read?.key === key;
  useWatchEffect(() => {
    if (settled || !version || !key) return;
    let current = true;
    const waiting = new AbortController();
    const settle = (body: string | null) => {
      if (!current) return;
      current = false;
      waiting.abort();
      setRead({ key, body });
    };
    const timer = setTimeout(() => settle(null), READ_MS);
    void pageConfirmed(slug, waiting.signal).then((open) => (open ? loadPageBody(slug, version) : null)).then(settle);
    return () => { current = false; waiting.abort(); clearTimeout(timer); };
  }, [key, settled]);
  if (!key || !canKeepPages()) return null;
  return read?.key === key ? read.body : undefined;
}
