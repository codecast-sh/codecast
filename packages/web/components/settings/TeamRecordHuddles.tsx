// Team settings > Huddles: whether every new huddle of the team's starts
// recording by itself (teams.record_huddles, callRecordings.autoRecordHuddle).
// Admins switch it; everyone else sees where it stands. Turning it on films
// every member's calls and spends recording minutes, so it goes through the
// shared review; turning it off is one press.
import { Video } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./ui";
import { ConsequentialSwitch, type SwitchLedger } from "../consequential/ConsequentialSwitch";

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

export function TeamRecordHuddles({ teamId, teamName, isAdmin }: { teamId: string; teamName: string; isAdmin: boolean }) {
  const on = useInboxStore((s) => !!s.teams.find((t: any) => t?._id === teamId)?.record_huddles);
  const setOn = useInboxStore((s) => s.setTeamRecordHuddles);
  return (
    <SettingsSection title="Huddles" icon={Video}>
      <SettingsRow label="Record every huddle" description="Video and audio, from the start">
        <ConsequentialSwitch
          on={on}
          ledger={teamRecordHuddlesLedger(teamName)}
          onTurnOn={() => void setOn(teamId, true)}
          onTurnOff={() => void setOn(teamId, false)}
          trigger={({ on, press, reviewing }) => (
            <span aria-haspopup="dialog" aria-expanded={reviewing} data-team-record-huddles={on ? "on" : "off"}>
              <Switch checked={on} disabled={!isAdmin} onCheckedChange={press} aria-label="Record every huddle" />
            </span>
          )}
        />
      </SettingsRow>
    </SettingsSection>
  );
}
