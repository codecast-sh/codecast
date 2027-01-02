// What the bell's panel lists. The panel draws these entries and the bell marks
// their rows read when it closes, so both take them from here.
import { groupIdleNotifications } from "@codecast/shared/contracts";

/** Folds each waiting burst into one entry (the same fold-up the hourly alert
 *  makes), then takes 20 ENTRIES, so a fleet of twenty sessions no longer
 *  pushes everything else out of the list. Rows come newest first. */
export const listEntries = (notifications: any[]) =>
  groupIdleNotifications(notifications, (n: any) => String(n._id)).slice(0, 20);

/** The unread notifications the panel lists, a folded burst's sessions included. */
export function listedUnreadIds(notifications: any[]): string[] {
  return listEntries(notifications)
    .flatMap((e) => (e.kind === "single" ? [e.row] : [...(e.digest ? [e.digest] : []), ...e.rows]))
    .filter((n) => !n.read)
    .map((n) => String(n._id));
}
