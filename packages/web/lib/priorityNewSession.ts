// New session on a priority: a session for a new piece of work under it,
// filed under the priority at creation (createSession's `priority` start), its
// composer prefilled to read everything the priority links first, then wait
// for what the person types after. Talking about the priority itself (its done
// condition, its shape) belongs to the priority's own session, not this.
// No store and relative imports only: the phone reads the prompt too (each app
// opens its own composer: web lib/openPrioritySession, the phone's openCompose).
import type { PriorityRow } from "@codecast/shared/contracts/priorities";

/** The prompt New session prefills: the priority's id, which the agent opens itself, then the person's own words. */
export function newSessionPrompt(row: Pick<PriorityRow, "short_id">): string {
  return `This is new work under ${row.short_id}. First run \`cast priorities show ${row.short_id}\` and read what it links (tasks, plans, sessions, PRs and call transcripts) so you know the priority, then do this:\n\n`;
}
