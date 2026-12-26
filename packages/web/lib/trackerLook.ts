import { ISSUE_PROVIDER_NAME, ISSUE_SYNC_APPS } from "./issueProviders";
import { CODECAST_TRACKER } from "./taskTracker";

/** The provider order every tracker list follows: the shared issue-sync
 *  provider list, so a provider added there appears here with no edit. Imports
 *  nothing with a hook or an icon library: the phone reads this file too. */
export const TRACKER_ORDER: readonly string[] = ISSUE_SYNC_APPS;

/** Trackers only an issue link names (read from an address, never synced). */
const LINK_TRACKER_NAME: Record<string, string> = { jira: "Jira", basecamp: "Basecamp" };

/** How a tracker is named. A provider the name table has not met yet is named
 *  by its id rather than hidden. */
export function trackerName(id: string): string {
  if (id === CODECAST_TRACKER) return "codecast";
  return (ISSUE_PROVIDER_NAME as Record<string, string>)[id] ?? LINK_TRACKER_NAME[id] ?? id;
}
