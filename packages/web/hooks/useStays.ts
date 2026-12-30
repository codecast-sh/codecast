import { useState } from "react";
import { useWatchEffect } from "./useWatchEffect";

/**
 * True once `on` has held for `ms`. A read counts as answered a render before the store draws what it brought, so what
 * says "there is none" waits a moment to be sure.
 */
export function useStays(on: boolean, ms = 50): boolean {
  const [stayed, setStayed] = useState(false);
  if (!on && stayed) setStayed(false);
  useWatchEffect(() => {
    if (!on) return;
    const wait = setTimeout(() => setStayed(true), ms);
    return () => clearTimeout(wait);
  }, [on, ms]);
  return on && stayed;
}
