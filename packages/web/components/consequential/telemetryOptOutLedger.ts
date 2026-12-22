// The review before the telemetry opt-out turns on (convex users.setTelemetryOptOut): turning it on deletes what
// codecast already stores of the person (ingest.purgeOptedOut), so it is never one bare press. Turning it off is.
import type { SwitchLedger } from "./ConsequentialSwitch";

export function telemetryOptOutLedger(): SwitchLedger {
  return {
    name: "Turn off telemetry",
    subject: "Your account",
    alert: "Can't be undone",
    figures: [],
    rows: [
      { k: "Deletes", v: "Stored replays, error reports and daemon logs", tone: "warn" },
      { k: "Stays on", v: "Sync, heartbeats and what the product needs to work" },
    ],
    stop: "Turn it off here",
    confirm: "Turn off and delete",
    keep: "Not now",
  };
}
