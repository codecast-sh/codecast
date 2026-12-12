// Brainstorm on a priority or one of its milestones: a new session whose
// composer is prefilled to read everything the priority links and think it
// through with the person; a change they agree on is made with
// `cast priorities`, so the next pass keeps it. Relative imports only (the
// phone may read the prompt).
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { useInboxStore } from "../store/inboxStore";

/** The prompt Brainstorm prefills: the priority's id (or a milestone's, `pri-N/sK`), which the agent opens itself. */
export function brainstormPrompt(row: Pick<PriorityRow, "short_id">, stepKey?: string): string {
  const ref = stepKey ? `${row.short_id}/${stepKey}` : row.short_id;
  return `Let's think through ${ref} together. Run \`cast priorities show ${row.short_id}\` and read everything it links (tasks, plans, sessions, PRs and call transcripts) before we start. When we agree on a change, make it with \`cast priorities\` so the next pass keeps it.`;
}

/** Brainstorm on web: the docked new-session composer, prefilled, so the page stays usable beside it. */
export const openBrainstorm = (row: Pick<PriorityRow, "short_id">, stepKey?: string) =>
  useInboxStore.getState().openCompose(brainstormPrompt(row, stepKey), undefined, { dock: true });
