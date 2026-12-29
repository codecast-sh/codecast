// The review before a GitHub organization's members are invited to a team: one
// press that emails people and opens the team's work to each who accepts, so
// it names the team, the role and what that role reads. No component in it, so
// the wording is tested without a browser.
import { tActive } from "@codecast/shared/i18n";
import type { SwitchLedger } from "./ConsequentialSwitch";

export function orgInviteLedger({ org, team }: { org: string; team: string }): SwitchLedger {
  return {
    name: tActive("Invite members"),
    subject: team,
    shift: null,
    figures: [],
    rows: [
      { k: tActive("Emails"), v: tActive("{org} members on Codecast", { org }), tone: "warn" },
      { k: tActive("Join as"), v: tActive("Member") },
      { k: tActive("Can read"), v: tActive("Shared sessions, tasks, docs, open channels"), tone: "warn" },
      { k: tActive("Seats"), v: tActive("One for each invite") },
      { k: tActive("To undo"), v: tActive("Remove them under Members") },
    ],
    confirm: tActive("Send invites"),
    keep: tActive("Not now"),
  };
}
