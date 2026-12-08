import { useState } from "react";
import { useWatchEffect } from "./useWatchEffect";

// Skips a Convex query for the first paint after the keyed value (e.g. conversation id)
// changes, then enables it on the next macrotask. Lets the message list paint before the
// non-critical query cascade fires.
export function useDeferUntilSettled(key: string | null | undefined): boolean {
  const [enabledKey, setEnabledKey] = useState<string | null | undefined>(key);
  useWatchEffect(() => {
    if (!key || enabledKey === key) return;
    const id = setTimeout(() => setEnabledKey(key), 0);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return enabledKey === key;
}
