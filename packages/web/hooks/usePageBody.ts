import { useState } from "react";
import { canKeepPages, heldPageBody, loadPageBody } from "../lib/pageBodies";
import { useWatchEffect } from "./useWatchEffect";

// Reading a kept page takes a few milliseconds. Past this the page is framed where it is served.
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
    const settle = (body: string | null) => {
      if (!current) return;
      current = false;
      setRead({ key, body });
    };
    const timer = setTimeout(() => settle(null), READ_MS);
    void loadPageBody(slug, version).then(settle);
    return () => { current = false; clearTimeout(timer); };
  }, [key, settled]);
  if (!key || !canKeepPages()) return null;
  return read?.key === key ? read.body : undefined;
}
