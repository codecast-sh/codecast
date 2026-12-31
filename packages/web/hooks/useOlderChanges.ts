// Paging a finished group of the changes list back through the records (docs/architecture/changes.md CH13). A page is
// read by when its changes ended, whatever the filters keep, so a press that brought nothing the reader can see reads on
// for a few pages before it asks again.
import { useCallback, useState } from "react";
import { useMoreCodeChanges } from "./useCodeChanges";
import { useWatchEffect } from "./useWatchEffect";

/** Pages one press reads while none of them holds a row the filters keep. */
const PAGES_A_PRESS = 5;

/** `held`: how many rows the group draws from now. */
export function useOlderChanges(how: "shipped" | "closed", repository: string | null, held: number) {
  const { more, done, loading, failed } = useMoreCodeChanges(how, undefined, repository);
  const [want, setWant] = useState<{ held: number; pages: number } | null>(null);
  useWatchEffect(() => {
    if (!want || loading) return;
    if (done || (failed && want.pages > 0) || held > want.held || want.pages >= PAGES_A_PRESS) { setWant(null); return; }
    setWant({ ...want, pages: want.pages + 1 });
    void more();
  }, [want, loading, done, failed, held, more]);
  const older = useCallback(() => setWant((w) => w ?? { held, pages: 0 }), [held]);
  return { older, done, loading: loading || !!want, failed: failed && !want };
}
