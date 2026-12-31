// Which machines may hold a copy of a pooled Claude account (accountPool.ts).
// Pure rules over rows already read.
import type { Doc } from "../_generated/dataModel";
import type { Share } from "./personalShares";

/** The pool label that opens a share to the team's line hosts. */
export const LINE_POOL = "line";
/** The pool label that opens a share to all of the team's cloud hosts, line work or not. */
export const CLOUD_POOL = "cloud";
/** Every label a share may carry. */
export const POOL_LABELS: readonly string[] = [LINE_POOL, CLOUD_POOL];

type HoldingDevice = Pick<Doc<"devices">, "device_id" | "is_remote" | "line_slots" | "user_id">;

const runsLineWork = (device: Pick<Doc<"devices">, "is_remote" | "line_slots">) => !!device.is_remote && !!device.line_slots?.length;
const oldest = (rows: Share[]) => [...rows].sort((a, b) => a._creationTime - b._creationTime)[0];

/**
 * The one row of an account that puts it on one of its owner's machines: the
 * personal row when it reaches the machine (no device list, or the machine on
 * it); else, on a host running line work, the oldest line-labelled team row.
 * An account with no personal row yet (shared before the personal pool
 * existed) reaches the owner's machines through its oldest team row until
 * ensurePersonalShares writes one. `rows` is every row of the account's.
 */
export function servingRow(rows: Share[], device: HoldingDevice): Share | undefined {
  const personal = rows.find((r) => !r.team_id);
  if (personal) {
    if (!personal.device_ids || personal.device_ids.includes(device.device_id)) return personal;
  } else if (!runsLineWork(device)) {
    return oldest(rows);
  }
  if (!runsLineWork(device)) return undefined;
  return oldest(rows.filter((r) => r.team_id && r.pools?.includes(LINE_POOL)));
}

/** May this machine hold a copy of the share? One of the owner's through
 *  servingRow (`ownerRows`: every row of the account's). A teammate's: every
 *  personal machine of a team share, and a cloud host only when the share is
 *  in the cloud pool, or in the line pool and the host runs line work. A
 *  personal row reaches no one else. */
export function deviceMayHold(share: Share, device: HoldingDevice, ownerRows: Share[] = [share]): boolean {
  if (String(device.user_id) === String(share.user_id)) return servingRow(ownerRows, device)?._id === share._id;
  if (!share.team_id) return false;
  if (!device.is_remote || share.pools?.includes(CLOUD_POOL)) return true;
  return !!share.pools?.includes(LINE_POOL) && runsLineWork(device);
}
