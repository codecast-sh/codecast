import { useEffect, useState } from "react";
import { clearSettingsAnchor, peekSettingsAnchor } from "../lib/settingsSections";

/**
 * Scroll a settings section into view when the link that opened Settings named
 * it (`/settings/team#machines`), once its rows exist. An in-app link hands its
 * fragment over (the dialog opens without a URL change); a hard load keeps it
 * in the location.
 */
export function useScrollToSettingsAnchor(id: string, ready: boolean): void {
  const [anchor] = useState(() => peekSettingsAnchor() ?? (typeof window === "undefined" ? "" : window.location.hash));
  const named = anchor === `#${id}`;
  useEffect(() => {
    if (!named || !ready) return;
    clearSettingsAnchor();
    // The settings dialog mounts its panel a frame after it opens: scroll once it is there.
    const t = window.setTimeout(() => document.getElementById(id)?.scrollIntoView({ block: "start" }), 60);
    return () => window.clearTimeout(t);
  }, [named, ready, id]);
}
