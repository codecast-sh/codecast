// Asks for a reading when a page opens and once a minute while it is on screen, for facts a subscription would re-run on
// every heartbeat or that live outside codecast. `ask` writes its answer into the store's shipReadings, stamped with when it was
// read, so a revisit draws the last one at once and its age says whether it still speaks of now.
import { useState } from "react";
import { subscribeCoarseTick } from "./useCoarseNow";
import { useWatchEffect } from "./useWatchEffect";

const EVERY_MS = 60_000;
/** An offline client's call never settles: one unanswered this long is lost, and the next minute asks again. A
 *  busy account's first answers take over 30 s, behind everything else the page opened with. */
const LOST_MS = 45_000;

/** The call's answer, or a rejection once it is lost. A lost call may still answer later, so what stores its answer
 *  belongs inside the call. */
export function inTime<T>(call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const lost = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("No answer came")), LOST_MS); });
  return Promise.race([call, lost]).finally(() => clearTimeout(timer));
}

/**
 * `asking`: an answer is on its way and none was lost since the last one came. `failed`: the last ask was refused or
 * lost, until one is answered. `ask` resolves to whether it was answered, its calls held to `inTime`. `key` names everything it reads; null (nothing
 * may be asked yet) asks nothing and stays `asking`.
 */
export function useAskEachMinute(key: string | null, ask: () => Promise<boolean>): { asking: boolean; failed: boolean } {
  const [last, setLast] = useState<{ key: string; is: "asking" | "answered" | "failed" } | null>(null);
  useWatchEffect(() => {
    if (!key) return;
    // The phone has no document, and its timers stop with the app.
    const page = typeof document === "undefined" ? null : document;
    let gone = false;
    let busy = false;
    const say = (is: "asking" | "answered" | "failed") => {
      if (!gone) setLast((was) => (was?.key === key && (was.is === is || (is === "asking" && was.is === "failed")) ? was : { key, is }));
    };
    const go = () => {
      if (busy || page?.visibilityState === "hidden") return;
      busy = true;
      say("asking");
      ask().then((ok) => say(ok ? "answered" : "failed"), () => say("failed")).finally(() => { busy = false; });
    };
    go();
    const stop = subscribeCoarseTick(EVERY_MS, go);
    page?.addEventListener("visibilitychange", go);
    return () => { gone = true; stop(); page?.removeEventListener("visibilitychange", go); };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps -- `key` names everything `ask` reads; a new closure each render must not ask again
  const is = last && last.key === key ? last.is : "asking";
  return { asking: is === "asking", failed: is === "failed" };
}
