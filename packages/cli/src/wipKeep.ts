/**
 * Where a repository is held (fetchHold.ts), a session's snapshot ref still moves to the newest snapshot, and one it
 * would drop keeps a name of its own: refs/codecast/wip-kept/<session>/<commit>. The namespace is apart from
 * refs/codecast/wip/, so nothing that restores, picks up or cleans up a session's snapshot takes one for the live one.
 *
 * Both happen in one push, bound to what origin held when it was asked: the old commit gets its name and the ref moves,
 * or neither does. When the old commit is not here to be named, or origin gives no answer, the session's ref stays as it
 * is and the new snapshot goes out under a kept name, so neither is lost.
 */

import { repoHeld } from "./fetchHold.js";
import { gitCommonDir } from "./gitFetch.js";
import { gitRead } from "./gitRead.js";
import { git, gitTry, wipRef } from "./wipSnapshot.js";

/** How a snapshot's push ended (wipSnapshot.ts pushWipSnapshot). */
export type WipPush = {
  ok: boolean;
  error?: string;
  permanent?: boolean;
  cannotFinish?: boolean;
  staysLocal?: boolean;
  /** Held only: the snapshot went out under a kept name and the session's ref stayed as it was, and why. */
  aside?: string;
};

export const WIP_KEPT_PREFIX = "refs/codecast/wip-kept";
export const keptWipRef = (conversationId: string, sha: string) => `${WIP_KEPT_PREFIX}/${conversationId}/${sha}`;

/** How often a push whose ref moved meanwhile asks again. */
const TRIES = 3;
const ASK_MS = 30_000;
const NO_LAZY = { GIT_NO_LAZY_FETCH: "1" };

/** Whether moving a ref from `old` to `sha` would drop `old`. What cannot be told counts as dropped. */
const drops = (cwd: string, old: string, sha: string) => old === sha ? Promise.resolve(false) : gitRead(cwd, ["merge-base", "--is-ancestor", old, sha], { env: NO_LAZY }).then(() => false, () => true);

/** Move each session's ref at `remote` to `sha`, keeping what it held. `push` runs one git push with these arguments and refspecs. */
export async function pushKeepingOlder(
  cwd: string,
  o: { remote: string; refs: ReadonlyMap<string, string>; sha: string; env?: NodeJS.ProcessEnv },
  push: (args: string[], refspecs: string[]) => Promise<WipPush>,
): Promise<WipPush> {
  const env = o.env?.GIT_SSH_COMMAND ? { GIT_SSH_COMMAND: o.env.GIT_SSH_COMMAND } : {};
  const ask = async (): Promise<Map<string, string> | null> => {
    const out = await gitRead(cwd, ["ls-remote", o.remote, ...o.refs.values()], { env, timeoutMs: ASK_MS }).catch(() => null);
    return out === null ? null : new Map(out.split("\n").filter(Boolean).map((l) => { const [oid, ref] = l.split("\t"); return [ref, oid] as const; }));
  };
  const aside = async (ids: Iterable<string>, why: string): Promise<WipPush> => {
    const res = await push([], [...ids].map((id) => `${o.sha}:${keptWipRef(id, o.sha)}`));
    return res.ok ? { ok: true, aside: why } : res;
  };

  let there = await ask();
  for (let n = 0; there && n < TRIES; n++) {
    const now = there;
    const [leases, refspecs, unnamed]: [string[], string[], string[]] = [[], [], []];
    for (const [id, ref] of o.refs) {
      const old = now.get(ref) ?? "";
      if (old === o.sha) continue;
      if (old && (await gitRead(cwd, ["cat-file", "-e", `${old}^{commit}`], { env: NO_LAZY }).then(() => false, () => true))) {
        unnamed.push(id);
        continue;
      }
      if (old && (await drops(cwd, old, o.sha))) refspecs.push(`${old}:${keptWipRef(id, old)}`);
      leases.push(`--force-with-lease=${ref}:${old}`);
      refspecs.push(`${o.sha}:${ref}`);
    }
    // No --force beside them: it would push past what the leases say.
    const res: WipPush = refspecs.length ? await push(["--atomic", ...leases], refspecs) : { ok: true };
    if (res.ok) return unnamed.length ? aside(unnamed, "the snapshot origin holds is not on this machine, so it could not be given a name") : res;
    if (res.cannotFinish || res.permanent) return res;
    there = await ask();
    const moved = there && [...o.refs.values()].some((ref) => there!.get(ref) !== now.get(ref));
    if (there && !moved) return aside(o.refs.keys(), `origin did not take the move (${res.error})`);
  }
  return aside(o.refs.keys(), there ? "the ref kept moving" : "origin did not say what it holds");
}

/**
 * Fetch a session's snapshot into the ref of the same name here. In a held repository one it would drop here is named
 * first; when that fails, nothing is fetched. Throws git's failure.
 */
export async function fetchWipRef(cwd: string, remote: string, conversationId: string): Promise<void> {
  const ref = wipRef(conversationId);
  const old = await gitTry(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  const held = old && (await repoHeld(cwd, (await gitCommonDir(cwd)) ?? cwd));
  if (old && held) {
    const now = await git(cwd, ["ls-remote", remote, ref]);
    if (await drops(cwd, old, now.split("\t")[0] || old)) await git(cwd, ["update-ref", keptWipRef(conversationId, old), old]);
  }
  await git(cwd, ["fetch", "--quiet", "--force", "--no-tags", remote, `+${ref}:${ref}`]);
}
