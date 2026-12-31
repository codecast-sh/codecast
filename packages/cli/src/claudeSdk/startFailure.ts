// A saved session whose host did not come up: what the person is told, in their words. The raw reason goes to the log.

const TROUBLES: Array<[RegExp, (agent: string) => string]> = [
  [/not logged in|run \/login|log ?in (again|required)|invalid api key|authenticat|unauthorized|\b401\b|oauth token/i, (agent) => `${agent} is signed out on this machine`],
  [/ENOSPC|no space left/i, () => "this machine's disk is full"],
  [/ENOMEM|out of memory|cannot allocate/i, () => "this machine ran out of memory"],
  [/ENOENT|no such file|command not found|could not change directory/i, (agent) => `a program or folder ${agent} needs is missing on this machine`],
  [/EACCES|permission denied|operation not permitted/i, (agent) => `this machine does not let ${agent} open a file it needs`],
];

export function plainStartTrouble(raw: string, agent: "claude" | "grok" = "claude"): string {
  const name = agent === "grok" ? "Grok" : "Claude";
  // A host that died before it listened leaves "connect ENOENT <its socket>", which says nothing of why.
  const said = raw.replace(/\bconnect E[A-Z]+ \S+/g, "");
  return TROUBLES.find(([pattern]) => pattern.test(said))?.[1](name) ?? `${name} stops while it is starting`;
}

/** What a session that cannot start says. No promise of a try on its own: machines make one only while a message waits. */
export const cannotStart = (reason: string) => `This session can't start: ${reason}. It is tried again as soon as you send a message or press Resume.`;

/** What a session says when this machine's Claude Code cannot run it here: starting it again changes nothing, an update does. */
export const claudeTooOld = (version: string | null, minimum: string) => `Claude Code ${version ?? "(unknown)"} is older than ${minimum}, which the SDK backend needs. Update Claude Code (claude update); the next message runs this session in tmux.`;

/**
 * A session that could not be started, or is waiting after too many failed starts. `holdReason` is why, on a message that
 * waits; `told` is the whole answer to a person who asked for the start. The message holds the raw reason, for the log.
 */
export class SdkStartError extends Error {
  constructor(readonly holdReason: string, raw = holdReason, readonly told = cannotStart(holdReason)) {
    super(`the session could not start: ${raw}`);
  }
}
