// New session on a priority: a session for a new piece of work under it,
// filed under the priority at creation (createSession's `priority` start), its
// composer prefilled to read everything the priority links first, then wait
// for what the person types after. Talking about the priority itself (its done
// condition, its shape) belongs to the priority's own session, not this.
// Each app opens its own composer with this prompt (web lib/openPrioritySession,
// the phone's openCompose); every placeholder title and the title pass read
// past it to the person's words (withoutNewSessionPreamble).

const preamble = (id: string) =>
  `This is new work under ${id}. First run \`cast priorities show ${id}\` and read what it links (tasks, plans, sessions, PRs and call transcripts) so you know the priority, then do this:`;

/** The prompt New session prefills: the priority's id, which the agent opens itself, then the person's own words. */
export function newSessionPrompt(row: { short_id: string }): string {
  return `${preamble(row.short_id)}\n\n`;
}

const ID = "\u0000";
const PREAMBLE = new RegExp(`^\\s*${preamble(ID).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").split(ID).join("[\\w-]+")}\\s*`);

/** The person's words in a prompt that opens with newSessionPrompt's preamble,
 *  which names nothing about the work; any other text as it is. */
export function withoutNewSessionPreamble(text: string): string {
  return text.replace(PREAMBLE, "");
}
