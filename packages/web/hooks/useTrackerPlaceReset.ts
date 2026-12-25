import { useEffect, useRef } from "react";
import { workspaceSwitched } from "../lib/taskTracker";

/**
 * The one rule for a Tracker pick across workspaces, on web and on the phone:
 * the tracker carries over, the place does not (a repository or project of one
 * workspace names nothing in another). `clear` runs once each time the
 * workspace key changes to another resolved key (lib/taskTracker
 * workspaceSwitched), so a remount in the same workspace and a key that is not
 * known yet leave the pick alone. `clear` must be a no-op when no place is picked.
 */
export function useTrackerPlaceReset(workspaceKey: string | null, clear: () => void): void {
  const last = useRef<string | null>(null);
  // eslint-disable-next-line no-restricted-syntax -- runs after every render so `clear` is the latest; only a change of the resolved key acts, and `last` keeps it to once
  useEffect(() => {
    if (workspaceKey === null) return;
    const before = last.current;
    last.current = workspaceKey;
    if (workspaceSwitched(before, workspaceKey)) clear();
  });
}
