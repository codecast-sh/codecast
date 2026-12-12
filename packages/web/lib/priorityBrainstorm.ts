// Brainstorm on a priority: a new session whose
// composer is prefilled to read everything the priority links and think it
// through with the person; a change they agree on is made with
// `cast priorities`, so the next pass keeps it. No store and relative imports
// only: the phone reads the prompt too (each app opens its own composer: web
// lib/openBrainstorm, the phone's openCompose).
import type { PriorityRow } from "@codecast/shared/contracts/priorities";

/** The prompt Brainstorm prefills: the priority's id, which the agent opens itself. */
export function brainstormPrompt(row: Pick<PriorityRow, "short_id">): string {
  return `Let's think through ${row.short_id} together. Run \`cast priorities show ${row.short_id}\` and read everything it links (tasks, plans, sessions, PRs and call transcripts) before we start. When we agree on a change, make it with \`cast priorities\` so the next pass keeps it.`;
}
