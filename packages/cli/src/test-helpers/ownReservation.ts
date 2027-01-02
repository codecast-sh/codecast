/** Write what this machine last read of its own reservation (workspace/ownReservation.ts): a label, null for none, or "unread". */
import * as fs from "node:fs";
import * as path from "node:path";
import { deviceId } from "../remote/device.js";
import { ownReservationFile } from "../workspace/ownReservation.js";

export function ownReservationIs(label: string | null | "unread"): void {
  if (label === "unread") fs.rmSync(ownReservationFile(), { force: true });
  else {
    fs.mkdirSync(path.dirname(ownReservationFile()), { recursive: true });
    fs.writeFileSync(ownReservationFile(), JSON.stringify({ device_id: deviceId(), reserved_for: label, read_at: Date.now() }));
  }
}
