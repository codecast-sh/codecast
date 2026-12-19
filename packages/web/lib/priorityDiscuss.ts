// Discuss on the /priorities call banner (components/priorities/CallLiveLine):
// the new-session composer on a draft that talks a call through against the
// viewer's priorities, ending where they say what they want to reshape.

/** The draft. `teamId` scopes the priorities read to the call's team: the session may open in another workspace's folder (or a personal one) when the viewer maps none to it. */
export function discussPrompt(call: string, teamId?: string): string {
  const ls = teamId ? `cast priorities ls --team ${teamId}` : "cast priorities ls";
  return `Let's talk through huddle ${call} against my priorities. Read the call (\`cast call ${call} --transcript\`) and my active priorities in its team (\`${ls}\`, mine only).

In under 300 words, quoting the lines behind each point: what my list misses, what should merge or split, which ranks changed. Propose the list as before → after, and change nothing until I agree.

What I want to reshape: `;
}
