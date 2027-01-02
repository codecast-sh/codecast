// The review before a session moves into a team's workspace: the team can read
// it from then on, so never one bare press (AGENTS.md, consequential presses).
// Moving to Personal only takes access away, so it has none.
import { tActive } from "@codecast/shared/i18n";
import type { WorkspaceChoice } from "../../lib/sessionWorkspace";
import type { SwitchLedger } from "./ConsequentialSwitch";

/** A private session takes the owner's sharing level for the team; a level set on the session travels with it. */
const reads = (visibility: string | null | undefined): string =>
  visibility === "summary" ? tActive("See its title and summary")
  : visibility === "full" ? tActive("Read it all, send messages")
  : tActive("What you share with this team");

/** The review of this move, or null when nobody gains access by it. */
export function workspaceMoveLedger(session: { title?: string; team_visibility?: string | null }, from: WorkspaceChoice | undefined, to: WorkspaceChoice): SwitchLedger | null {
  if (!to.teamId || to.current) return null;
  return {
    name: tActive("Move to workspace"),
    subject: session.title || tActive("Untitled session"),
    shift: [from?.name ?? tActive("Personal"), to.name],
    figures: [],
    rows: [
      { k: tActive("Who"), v: tActive("Everyone in {team}", { team: to.name }), tone: "warn" },
      { k: tActive("They get"), v: reads(session.team_visibility), tone: "warn" },
      ...(from?.teamId ? [{ k: tActive("Loses access"), v: from.name }] : []),
      { k: tActive("To undo"), v: tActive("Move it back") },
    ],
    confirm: tActive("Move and share"),
    keep: tActive("Cancel"),
  };
}
