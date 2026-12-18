// The review Team settings shows before a team records every huddle
// (components/settings/TeamRecordHuddles, teams.record_huddles).
import type { SwitchLedger } from "../components/consequential/ConsequentialSwitch";

export function teamRecordHuddlesLedger(team: string): SwitchLedger {
  return {
    name: "Record every huddle",
    subject: team,
    figures: [],
    rows: [
      { k: "Records", v: "Video and audio of each new huddle", tone: "warn" },
      { k: "Starts", v: "Seconds after the first person joins" },
      { k: "Everyone in it", v: "Sees the recording mark" },
      { k: "Who can watch", v: "Same as a recording started by hand", tone: "ok" },
    ],
    stop: "Stop in the huddle, or turn this off",
    confirm: "Record every huddle",
  };
}
