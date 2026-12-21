// The review before "Move existing sessions" puts a repo's earlier sessions into
// a project: it reorganizes sessions already in the inbox, so never one bare
// press (AGENTS.md, consequential presses). The link itself places only new ones.
import { tActive } from "@codecast/shared/i18n";
import type { SwitchLedger } from "./ConsequentialSwitch";

/** `count` is the server's count as the person reads it ("37", "1000+"), or null while it is still counting. */
export function repoLinkMoveLedger(project: string, repo: string, count: { text: string; one: boolean } | null): SwitchLedger {
  return {
    name: tActive("Move sessions"),
    subject: project,
    shift: null,
    figures: [{ value: count?.text ?? "…", label: count?.one ? tActive("session moves") : tActive("sessions move") }],
    rows: [
      { k: tActive("From"), v: repo },
      { k: tActive("Moves"), v: tActive("Yours with no project, task or parent") },
      { k: tActive("Stays"), v: tActive("A pick, a task or plan, a worker"), tone: "ok" },
      { k: tActive("To undo"), v: tActive("Undo move beside the repo") },
    ],
    confirm: tActive("Move"),
    keep: tActive("Cancel"),
  };
}
