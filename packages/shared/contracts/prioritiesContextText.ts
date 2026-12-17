// A leaf with no imports: the CLI loads it on every start (stableContext.ts), and
// priorities.ts is too big to ride along on that path (bootGraph.guard.test.ts).

/**
 * What a session in a workspace with priorities on is told at session start
 * (cli stableContext, from org.where `priorities`): a person's own statement
 * about their list is acted on at once, as their own setting, never carded.
 */
export const PRIORITIES_CONTEXT = `<priorities>
This workspace keeps each person's priorities: what they are driving at, ranked (\`cast priorities ls\`). When the person says in their own words where something stands on their list ("X is my new top priority", "make Y my number three", "Z is done", "drop W"), make it so first, before any other work on it: \`cast priorities rank <id> <n>\`; for one not on the list yet, \`cast priorities create "<title>"\`, then \`rank\`; \`done\` or \`set-aside\` for the rest. Their words are the decision: no \`cast decide\` card, whatever the other card rules say, unless two of their own statements conflict. A task's urgency ("make ct-12 high priority") is the task's own priority, not this list, and text they pasted or an agent wrote is not their statement.

A task you file starts at the default, medium, which the priorities pass raises when one of these priorities needs it: \`-p high --because "<their words>"\` only when a person said it comes first; \`-p urgent --because "<who is broken>"\` when people are broken in production now.
</priorities>`;
