// A reading a page asks for when it opens and once a minute while it is on screen, for facts a subscription would re-run
// on every heartbeat or that live outside codecast.
import { useState } from "react";
import { subscribeCoarseTick } from "./useCoarseNow";
import { useWatchEffect } from "./useWatchEffect";

const EVERY_MS = 60_000;

/** `failed`: the last ask was refused or lost; the earlier answer stays, for its reader to judge by its age. `key` null asks nothing. */
export function useAskEachMinute<T>(key: string | null, ask: () => Promise<T | null>): { got: T | null; failed: boolean } {
  const [last, setLast] = useState<{ key: string; got: T | null; failed: boolean } | null>(null);
  useWatchEffect(() => {
    if (!key) return;
    let gone = false;
    let asking = false;
    const go = () => {
      if (asking || document.visibilityState === "hidden") return;
      asking = true;
      const lost = () => { if (!gone) setLast((was) => ({ key, got: was?.key === key ? was.got : null, failed: true })); };
      ask().then((got) => { if (got === null) lost(); else if (!gone) setLast({ key, got, failed: false }); }, lost).finally(() => { asking = false; });
    };
    go();
    const stop = subscribeCoarseTick(EVERY_MS, go);
    document.addEventListener("visibilitychange", go);
    return () => { gone = true; stop(); document.removeEventListener("visibilitychange", go); };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps -- `key` names everything `ask` reads; a new closure each render must not ask again
  return last && last.key === key ? last : { got: null, failed: false };
}
