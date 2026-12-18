import { useState } from "react";
import { useWatchEffect } from "./useWatchEffect";

/** Whether this tab or window is on screen (document.visibilityState). */
export function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(true);
  useWatchEffect(() => {
    const sync = () => setVisible(document.visibilityState !== "hidden");
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);
  return visible;
}
