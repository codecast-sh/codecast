/**
 * The code a session starts from when the server sends it straight to this host (start_from on start_session), with no
 * laptop to prepare it. The host's checkout moves only when someone moves it: Codecast Mac 2 gave such a session a
 * worktree 2,061 commits behind main on 2027-01-02. So the worktree is made from origin's default branch, fetched now.
 * When the fetch fails the session starts anyway and is told how old its code is.
 *
 * What it is told is built here from commit ids, dates and fixed words. Anything origin wrote, an error or a branch's
 * name, stays in this machine's log: the session reads these words as codecast's own.
 */
import { fetchStopped } from "./fetchHold.js";
import { fetchRemote, gitCommonDir, MAIN_WAIT_MS, NO_CLEANUP, waitAtMost, type FetchResult } from "./gitFetch.js";
import { gitEnvFor, isGitAuthError } from "./gitIdentity.js";
import { execFileAsync } from "./proc.js";
import { defaultRefAsync } from "./workflow/startFacts.js";

export interface StartBase {
  /** What the worktree starts from, as conversations.cloud_seed keeps it. */
  seed?: { source: "origin_main"; base: string; reason?: string };
  /** What to tell the session when its code is old. */
  old?: string;
}

async function read(cwd: string, ...args: string[]): Promise<string> {
  try {
    return (await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf-8", timeout: 30_000 })).stdout.trim();
  } catch {
    return "";
  }
}

/** Why a fetch gave nothing, in our own words, or null when it worked. */
function failureOf(res: FetchResult | undefined): string | null {
  if (!res) return "origin took too long to answer";
  if (res.ok) return null;
  if (res.stopped) return "fetching is paused on this machine";
  if (res.timedOut) return "the download stopped before it finished";
  if (isGitAuthError(res.stderr) || /host key verification failed/i.test(res.stderr)) return "this machine has no access to the repository";
  if (/could not resolve|timed out|refused|unreachable|unable to access/i.test(res.stderr)) return "origin could not be reached";
  return "git could not fetch from origin";
}

/** "4 hours", "6 days". */
function ageOf(ms: number): string {
  const hours = Math.max(0, Math.round(ms / 3_600_000));
  const [n, unit] = hours < 48 ? [hours, "hour"] : [Math.round(hours / 24), "day"];
  return n === 0 ? "less than an hour" : `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** origin's default branch as this checkout has it, or null. One that never fetched may lack origin/HEAD, which says so. */
async function originRef(root: string): Promise<string | null> {
  return (await defaultRefAsync(root)) ?? ((await read(root, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/master")) ? "origin/master" : null);
}

type Create<T> = (repoRoot: string, name: string) => Promise<T | { error: string }>;

/**
 * What a start_session with `start_from` adds: `create` makes its worktree at origin's default branch, and a session that
 * runs in the checkout itself (`isolated` false) is looked at here. `tell` gets what it started from, before the agent
 * starts, so the server has it in time for the first turn.
 */
export async function freshStarts<T extends object>(asked: unknown, cwd: string, isolated: boolean, create: Create<T>, tell: (base: StartBase) => Promise<unknown>, log: (line: string) => void): Promise<Create<T>> {
  if (!asked) return create;
  const look = (at: string, name: string | null) => freshStart(at, name, asked, log).catch((e) => {
    log(`[START] could not start ${name ?? at} from a fresh origin: ${e instanceof Error ? e.message : e}`);
    return null;
  });
  if (!isolated) {
    const base = await look(cwd, null);
    if (base?.old) await tell(base);
  }
  return async (repoRoot, name) => {
    const base = await look(repoRoot, name);
    const made = await create(repoRoot, name);
    if (base && !("error" in made)) {
      log(`[START] ${name} starts from ${base.seed?.base.slice(0, 10) ?? "the checkout"}${base.old ? `: ${base.old}` : ""}`);
      await tell(base);
    }
    return made;
  };
}

/**
 * Fetch origin's default branch for a start in `cwd`, and make `worktree`'s branch (codecast/<worktree>) at it, which the
 * worktree made next checks out. `worktree` is null for a start in the checkout itself, whose files and branch stay as
 * they are. Null when there is nothing to do or say: a folder outside git or with no origin, or a worktree made before.
 */
export async function freshStart(cwd: string, worktree: string | null, asked: unknown, log: (line: string) => void = () => {}, now = Date.now()): Promise<StartBase | null> {
  const root = await read(cwd, "rev-parse", "--show-toplevel");
  const branch = `codecast/${worktree}`;
  if (!root || !(await read(root, "config", "--get", "remote.origin.url"))) return null;
  if (worktree && await read(root, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`)) return null;
  const dir = (await gitCommonDir(root)) ?? root;
  const known = await originRef(root);
  const [remote, ...rest] = (known ?? "origin").split("/");
  const args = ["--quiet", remote!, ...(rest.length ? [rest.join("/")] : [])]; // every branch, while none is known here
  const res = await waitAtMost(fetchRemote(root, args, { env: gitEnvFor(root), config: NO_CLEANUP, stop: () => fetchStopped(root, dir) }), MAIN_WAIT_MS);
  const failed = failureOf(res);
  if (failed) log(`[START] could not fetch ${args.slice(1).join(" ")} in ${root}: ${res ? res.stderr.slice(0, 500) : failed}`);

  const ref = known ?? await originRef(root);
  const base = ref ? await read(root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`) : "";
  const head = await read(root, "rev-parse", "HEAD");
  const from = (worktree && base) || head;
  if (!from) return null;
  if (worktree && base) await execFileAsync("git", ["-C", root, "branch", "--no-track", branch, base], { timeout: 30_000 });
  const behind = worktree || !base ? 0 : Number(await read(root, "rev-list", "--count", `HEAD..${base}`));
  const at = Number(await read(root, "show", "-s", "--format=%ct", from)) * 1000;
  const commit = `commit ${from.slice(0, 10)} from ${new Date(at).toISOString().slice(0, 10)}, ${ageOf(now - at)} old`;
  const why = failed ?? (base ? null : "its default branch is not known here");
  const said = [
    ...(why ? [`This machine could not get the newest code from origin (${why}), so this session's code may be old: it starts from ${commit}.`] : []),
    ...(behind ? [`The checkout this session works in is at ${commit}, ${behind} commit${behind === 1 ? "" : "s"} behind origin's default branch${failed ? " as it was last fetched" : ""}.`] : []),
  ];
  return {
    ...(worktree && base ? { seed: { source: "origin_main", base, ...(asked === "origin_main" ? {} : { reason: "no laptop with this folder could send its checkout" }) } } : {}),
    ...(said.length ? { old: `${said.join(" ")} Before relying on it, check whether origin has moved.` } : {}),
  };
}
