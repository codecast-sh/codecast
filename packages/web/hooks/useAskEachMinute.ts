// Asks for a reading when a page opens and once a minute while it is on screen, for facts a subscription would re-run on
// every heartbeat or that live outside codecast. `ask` writes its answer into the store's shipReadings, stamped with when it was
// read, so a revisit draws the last one at once and its age says whether it still speaks of now.
import { useState } from "react";
import { subscribeCoarseTick } from "./useCoarseNow";
import { useWatchEffect } from "./useWatchEffect";

const EVERY_MS = 60_000;
/** An offline client's call never settles: one unanswered this long counts as failed, and the next minute asks again. */
const LOST_MS = 20_000;

/**
 * `asking`: an answer is on its way and none was lost since the last one came. `failed`: the last ask was refused or
 * lost, until one is answered. `ask` resolves to whether it was answered. `key` names everything it reads; null (nothing
 * may be asked yet) asks nothing and stays `asking`.
 */
export function useAskEachMinute(key: string | null, ask: () => Promise<boolean>): { asking: boolean; failed: boolean } {
  const [last, setLast] = useState<{ key: string; is: "asking" | "answered" | "failed" } | null>(null);
  useWatchEffect(() => {
    if (!key) return;
    let gone = false;
    let busy = false;
    const say = (is: "asking" | "answered" | "failed") => {
      if (!gone) setLast((was) => (was?.key === key && (was.is === is || (is === "asking" && was.is === "failed")) ? was : { key, is }));
    };
    const go = () => {
      if (busy || document.visibilityState === "hidden") return;
      busy = true;
      say("asking");
      let timer: ReturnType<typeof setTimeout>;
      const lost = new Promise<boolean>((done) => { timer = setTimeout(() => done(false), LOST_MS); });
      Promise.race([ask(), lost]).then((ok) => say(ok ? "answered" : "failed"), () => say("failed")).finally(() => { clearTimeout(timer); busy = false; });
    };
    go();
    const stop = subscribeCoarseTick(EVERY_MS, go);
    document.addEventListener("visibilitychange", go);
    return () => { gone = true; stop(); document.removeEventListener("visibilitychange", go); };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps -- `key` names everything `ask` reads; a new closure each render must not ask again
  const is = last && last.key === key ? last.is : "asking";
  return { asking: is === "asking", failed: is === "failed" };
}
