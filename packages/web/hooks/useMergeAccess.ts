// Whether GitHub holds a pull request for the account a merge would go out as, and whether that account may pass its
// protection. Asked only when the row says it may be held; per reader and per head, so it is never stored. The phone's
// bundle reaches this file: relative imports, nothing DOM-only.
import { useState } from "react";
import { useAction } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { maybeHeld, type MergeAccess, type MergePull } from "../lib/prMerge";
import { useWatchEffect } from "./useWatchEffect";

const api = _api as any;

export function useMergeAccess(pr: MergePull): MergeAccess | null {
  const ask = useAction(api.prCli.mergeAccess);
  const key = maybeHeld(pr) ? `${pr.repository}#${pr.number}@${pr.head_sha ?? ""}` : null;
  const [held, setHeld] = useState<{ key: string; access: MergeAccess } | null>(null);
  useWatchEffect(() => {
    if (!key) return;
    let live = true;
    ask({ repository: pr.repository, number: pr.number })
      .then((r) => { const a = r as (MergeAccess & { error?: string }) | null; if (live && a && !a.error) setHeld({ key, access: a }); })
      .catch(() => {});
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps -- one ask to a head
  return held && held.key === key ? held.access : null;
}
