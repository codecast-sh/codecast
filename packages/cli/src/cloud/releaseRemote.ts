// Gives back the worktree a refused cloud placement leaves on its host.
import { spawnSync } from "../proc.js";
import { shq, sshBase, sshDestination, type RemoteHost } from "../remote/session-move.js";
import { HOST_PATH_EXPORT } from "./syncSide.js";

/** What the host printed in place of running destroy: its cast has no destroy guard (no --force), so its plain destroy would not look. */
const NO_DESTROY_GUARD = "codecast: no destroy guard";

export interface ReleaseResult {
  removed: boolean;
  /** Why the worktree stays, or why its removal is not confirmed. */
  kept?: string;
  /** Destroy was sent but nothing settles what it did (the connection dropped, it timed out, no answer): the tree may or may not be there. */
  unconfirmed?: true;
}

/**
 * A worktree acquired on the host for a placement the server then refused (the row was re-pointed or re-parked while
 * the ssh ran). It is removed only when this start made it AND made up its name: `created` alone is not enough, since
 * a name the row carried may be another start's tree too. Such a name never reaches anyone before a placement: the
 * server writes worktree_name only when it places (cloud.ts placeConversation returns before its patch when it
 * refuses), and the host's reservation (stageCloudInputs) refuses a name whose folder or record exists, so no other
 * start can hold it. Even then the host's own guard decides: a plain `cast ws destroy`, never --force, which keeps a
 * tree holding uncommitted files (a seed of the laptop's uncommitted work is one), commits on no remote, a nested tree
 * or a running process. A host cast whose destroy has no guard (its help names no --force) removes without looking,
 * so the tree stays there. "Kept" is said only when nothing was sent, the host has no guard, or the guard refused;
 * a timeout, a signal, a dropped connection or an answer without `destroyed:` may have come after the tree went, so
 * its removal is reported as not confirmed. Never throws: the refusal is the outcome the caller prints.
 */
export function releaseRemoteWorkspace(host: RemoteHost, repoPath: string, ws: { name: string; created: boolean }, opts: { nameMadeHere: boolean }): ReleaseResult {
  if (!ws.created) return { removed: false, kept: "this start did not make it: it was on the host already" };
  if (!opts.nameMadeHere) return { removed: false, kept: "its name came from the row, so another start of it may use the same tree" };
  const name = shq(ws.name);
  const result = spawnSync("ssh", [...sshBase(host), sshDestination(host),
    `${HOST_PATH_EXPORT}; cd ${shq(repoPath)} && if cast ws destroy --help 2>/dev/null | grep -q -e --force; then cast ws destroy ${name}; else echo ${shq(NO_DESTROY_GUARD)}; fi`,
  ], { encoding: "utf-8", stdio: "pipe", env: process.env, timeout: 5 * 60_000, maxBuffer: 16 * 1024 * 1024 });
  const out = String(result.stdout ?? "");
  if (out.includes(NO_DESTROY_GUARD)) return { removed: false, kept: "the host's cast has no destroy guard, so its destroy would not check for unsaved work" };
  // The line destroy prints once the tree is gone; a step after it may still exit non-zero.
  if (out.split("\n").some((line) => line.trim().startsWith(`destroyed: ${ws.name}`))) return { removed: true };
  const said = `${result.stderr ?? ""}\n${out}`.split("\n").map((l) => l.trim()).filter(Boolean);
  // Only the guard's own refusal says the tree is there.
  if (said.some((l) => l.startsWith("destroy refused"))) {
    const reasons = said.filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
    return { removed: false, kept: `the host's guard kept it (${reasons.length ? reasons.join("; ") : said.find((l) => l.startsWith("destroy refused"))})` };
  }
  // So do the refusals destroy makes before it changes anything: the host's never-touch list or a nested tree keeps it
  // ("<name> is kept: why"), or a live run works in it ("refused: <name> is in use by ...").
  const failed = said.find((l) => l.startsWith(`destroy failed: ${ws.name} is kept: `) || l.startsWith(`destroy failed: refused: ${ws.name} `));
  if (failed) return { removed: false, kept: `the host kept it (${failed.slice("destroy failed: ".length)})` };
  // Anything else (a timeout, a signal, a dropped connection, an answer that settles nothing) may have come after the
  // tree went: its removal is not confirmed either way.
  const cause = result.error ? result.error.message : result.signal ? `signal ${result.signal}` : `exit ${result.status}`;
  const last = said.at(-1);
  return { removed: false, unconfirmed: true, kept: `its removal is not confirmed and it may still be there (${cause}${last ? `: ${last}` : ""})` };
}

/** The line a refused placement prints about its worktree: removed, or kept with its path, the host and why. */
export function releaseLine(result: ReleaseResult, ws: { name: string; path: string }, hostName: string): string {
  if (result.removed) return `removed worktree ${ws.name} on ${hostName}`;
  if (result.unconfirmed) return `worktree ${ws.name} at ${ws.path} on ${hostName}: ${result.kept}`;
  return `kept worktree ${ws.name} at ${ws.path} on ${hostName}: ${result.kept}`;
}
