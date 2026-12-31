/**
 * What the remotes hold at this moment, asked of them. Every check that lets work go because "a remote has it" asks
 * here: codecast's fetches prune nothing (gitFetch.ts), so a remote-tracking ref can name a branch its remote deleted
 * long ago, and what only such a ref reaches is on no remote. No ref here is read as proof, and none is changed.
 *
 * A remote that cannot be asked proves nothing, and its caller keeps what it was about to let go.
 */

import { fetchForCheck } from "./fetchHold.js";
import { gitEnvFor } from "./gitIdentity.js";
import { gitRead } from "./gitRead.js";

const ASK_MS = 30_000;

/** A remote's branches, its `refs/backup/*` (where a session parks commits it cannot push to a branch), and whatever else its fetch refspecs name. */
interface RemoteRefs { refs: Map<string, string>; head: { oid: string; branch: string | null } | null }

export interface RemotesNow {
  /** The commits the remotes' refs are at that this repository holds: what they reach is on a remote. */
  tips: string[];
  /** Origin's default branch: the commit it is at, whether this repository holds it, and its name to print. */
  main: { oid: string; here: boolean; name: string } | null;
}

const why = (err: unknown) => String((err as Error)?.message ?? err).split("\n")[0].slice(0, 160);
const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);
const refspecs = async (cwd: string, remote: string) => lines(await gitRead(cwd, ["config", "--get-all", `remote.${remote}.fetch`]).catch(() => ""));

async function askRemote(cwd: string, remote: string, env?: NodeJS.ProcessEnv): Promise<RemoteRefs> {
  const sources = (await refspecs(cwd, remote)).filter((s) => !s.startsWith("^")).map((s) => s.replace(/^\+/, "").split(":")[0]).filter((s) => s.startsWith("refs/"));
  const out = await gitRead(cwd, ["ls-remote", "--symref", remote, "HEAD", ...new Set(["refs/heads/*", "refs/backup/*", ...sources])], { env: env?.GIT_SSH_COMMAND ? { GIT_SSH_COMMAND: env.GIT_SSH_COMMAND } : {}, timeoutMs: ASK_MS });
  const found: RemoteRefs = { refs: new Map(), head: null };
  let branch: string | null = null;
  for (const line of lines(out)) {
    const [value, name] = line.split("\t");
    if (name === "HEAD") {
      const to = /^ref: refs\/heads\/(.+)$/.exec(value)?.[1];
      if (to) branch = to;
      else found.head = { oid: value, branch };
    } else if (name && !value.startsWith("ref: ")) found.refs.set(name, value);
  }
  return found;
}

/** Those of `oids` that are commits this repository holds. */
async function commitsHere(cwd: string, oids: Iterable<string>): Promise<Set<string>> {
  const asked = [...new Set(oids)];
  if (!asked.length) return new Set();
  const out = await gitRead(cwd, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: `${asked.join("\n")}\n`, env: { GIT_NO_LAZY_FETCH: "1" } });
  return new Set(lines(out).filter((l) => l.endsWith(" commit")).map((l) => l.split(" ")[0]));
}

/** Ask every remote of `cwd`'s repository, or those named. `failed` when one did not answer. */
export async function remotesNow(cwd: string, opts: { remotes?: readonly string[]; env?: NodeJS.ProcessEnv } = {}): Promise<RemotesNow | { failed: string }> {
  try {
    const remotes = opts.remotes ?? lines(await gitRead(cwd, ["remote"]));
    const answers = await Promise.all(remotes.map((remote) => askRemote(cwd, remote, opts.env ?? gitEnvFor(cwd)).then((r) => ({ remote, ...r }), (err) => ({ remote, failed: why(err) }))));
    const failed = answers.flatMap((a) => ("failed" in a ? [`${a.remote} (${a.failed})`] : []));
    if (failed.length) return { failed: `could not ask ${failed.join(", ")}` };
    const asked = answers as Array<{ remote: string } & RemoteRefs>;
    const origin = asked.find((a) => a.remote === "origin");
    let main: { oid: string; name: string } | null = origin?.head ? { oid: origin.head.oid, name: origin.head.branch ? `origin/${origin.head.branch}` : "origin's default branch" } : null;
    if (origin && !main) {
      // Its HEAD names a branch it does not have. The one this repository knows as its default counts while origin has it.
      const branch = (await gitRead(cwd, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).catch(() => "")).replace(/^refs\/remotes\/origin\//, "") || "main";
      const oid = origin.refs.get(`refs/heads/${branch}`);
      if (oid) main = { oid, name: `origin/${branch}` };
    }
    const here = await commitsHere(cwd, [...asked.flatMap((a) => [...a.refs.values()]), ...(main ? [main.oid] : [])]);
    return { tips: [...here], main: main && { ...main, here: here.has(main.oid) } };
  } catch (err) {
    return { failed: `could not ask the remotes (${why(err)})` };
  }
}

/** remotesNow, asked again after a fetch when what this repository holds is not `enough` to judge by. */
export async function remotesNowFetched(cwd: string, enough: (now: RemotesNow) => boolean | Promise<boolean>, opts: Parameters<typeof remotesNow>[1] = {}): Promise<RemotesNow | { failed: string }> {
  const now = await remotesNow(cwd, opts);
  if ("failed" in now || (await enough(now))) return now;
  await fetchForCheck(cwd);
  return remotesNow(cwd, opts);
}

/** Origin's default branch is here, or origin has none. */
export const mainIsHere = (now: RemotesNow) => now.main?.here ?? true;

const LATELY_MS = 60_000;
const lately = new Map<string, { at: number; run: ReturnType<typeof remotesNow> }>();

/** remotesNowFetched with origin's default branch here, asked once a minute per `repoKey`: a sweep judges dozens of worktrees of one repository. */
export function remotesLately(cwd: string, repoKey: string, remotes?: readonly string[]): ReturnType<typeof remotesNow> {
  const key = [repoKey, ...(remotes ?? ["*"])].join("\0");
  const prior = lately.get(key);
  if (prior && Date.now() - prior.at < LATELY_MS) return prior.run;
  const run = remotesNowFetched(cwd, mainIsHere, { remotes });
  lately.set(key, { at: Date.now(), run });
  return run;
}

/** The stdin of a `--stdin` revision walk over `from` that leaves out what `tips` reach. */
export const beyond = (from: readonly string[], tips: readonly string[]) => [...from, ...tips.map((t) => `^${t}`), ""].join("\n");

/** Whether `tips` reach `sha`. */
export const reachedBy = async (cwd: string, sha: string, tips: readonly string[]) =>
  (await gitRead(cwd, ["rev-list", "--max-count=1", "--stdin"], { input: beyond([sha], tips) })) === "";

/** Where a remote ref is fetched to, by the first refspec that takes it. */
function trackedAs(ref: string, specs: readonly string[]): string | null {
  for (const spec of specs) {
    const [from, to] = spec.replace(/^\+/, "").split(":");
    if (!to) continue;
    if (from === ref) return to;
    const [before, after] = from.split("*");
    if (after === undefined || !ref.startsWith(before) || !ref.endsWith(after) || ref.length < before.length + after.length) continue;
    return to.replace("*", () => ref.slice(before.length, ref.length - after.length));
  }
  return null;
}

/**
 * Whether a fetch that exited 1 failed only for branches that have no place here because an old bookmark stands in it:
 * git keeps no ref `a/b` beside a ref `a`, brings everything else and exits 1. Those branches; null when that is not
 * what happened, origin's default branch did not come through, or the remote cannot be asked.
 */
export async function blockedBranches(cwd: string, remote: string, env?: NodeJS.ProcessEnv): Promise<string[] | null> {
  const asked = await askRemote(cwd, remote, env).catch(() => null);
  if (!asked) return null;
  const specs = await refspecs(cwd, remote);
  const here = new Map(lines(await gitRead(cwd, ["for-each-ref", "--format=%(refname) %(objectname)"]).catch(() => "")).map((l) => l.split(" ") as [string, string]));
  const folders = new Set([...here.keys()].flatMap(parents));
  const main = asked.head?.branch && trackedAs(`refs/heads/${asked.head.branch}`, specs);
  if (main && here.get(main) !== asked.head!.oid) return null;
  const blocked = [...asked.refs.keys()].filter((ref) => {
    const at = trackedAs(ref, specs);
    return !!at && !here.has(at) && (folders.has(at) || parents(at).some((p) => here.has(p)));
  });
  return blocked.length ? blocked.map((ref) => ref.replace(/^refs\/heads\//, "")).sort() : null;
}

/** The refs that would stand where `ref` needs a folder: refs/remotes/origin/a for refs/remotes/origin/a/b. */
const parents = (ref: string) => { const parts = ref.split("/"); return parts.slice(3).map((_, i) => parts.slice(0, i + 3).join("/")); };
