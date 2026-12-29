// How Deploy's wait (awaitDeploy.ts) names who publishes a target and what a release said of it.
import type { DeployTargetRow } from "./awaitDeploy.js";

/** Who sends a target another machine publishes, in words: their name and machine as the server names them. */
export function publisherWords(p: DeployTargetRow["publisher"]): string {
  const name = p?.name?.trim();
  const machine = p?.machine?.trim();
  if (name && machine) return `${name}'s machine (${machine})`;
  if (name) return `${name}'s machine`;
  return machine ? `the machine that publishes it (${machine})` : "the machine that publishes it";
}

/** A release's result line for one target (`FAIL  cli  …`), when its output holds one. */
export const resultLine = (line: string, target: string) => new RegExp(`^\\s*(FAIL|live|-)\\s+${target}(\\s|$)`).test(line);

/** A release's last lines, as far as they speak of one target: the others' lines ("- mobile not named") say nothing of it. */
export function ownLines(last: string, target: string): string {
  const own = last.split(" | ").filter((l) => resultLine(l, target));
  return own.length ? own.map((l) => l.trim().replace(/^FAIL\s+/, "").replace(/\s+/g, " ")).join("; ") : last;
}
