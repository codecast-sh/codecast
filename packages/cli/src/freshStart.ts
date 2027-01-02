/**
 * The code a session starts from when the server sends it straight to this host (start_from on start_session), with no
 * laptop to prepare it. The host's checkout moves only when someone moves it: Codecast Mac 2 gave such a session a
 * worktree 2,061 commits behind main on 2027-01-02. So the worktree is made from origin's default branch, fetched now.
 * When the fetch fails the session starts anyway and is told how old its code is.
 */
import { fetchStopped } from "./fetchHold.js";
import { fetchRemote, gitCommonDir, MAIN_WAIT_MS, NO_CLEANUP, waitAtMost } from "./gitFetch.js";
import { gitEnvFor } from "./gitIdentity.js";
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

/** The line of a git failure that says why, with no login a URL may carry. */
function whyOf(stderr: string): string {
  const lines = stderr.split("\n").map((l) => l.trim()).filter((l) => l && !/^warning:/i.test(l));
  return (lines[0] ?? "no reason given").replace(/\/\/[^@/\s]+@/g, "//").slice(0, 200);
}

/** "4 hours", "6 days". */
function ageOf(ms: number): string {
  const hours = Math.max(0, Math.round(ms / 3_600_000));
  const [n, unit] = hours < 48 ? [hours, "hour"] : [Math.round(hours / 24), "day"];
  return n === 0 ? "less than an hour" : `${n} ${unit}${n === 1 ? "" : "s"}`;
}

type Create<T> = (repoRoot: string, name: string) => Promise<T | { error: string }>;

/**
 * What a start_session with `start_from` adds: `create` makes its worktree at origin's default branch, and a session that
 * runs in the checkout itself (`isolated` false) is looked at without waiting. `tell` gets what it started from.
 */
export function freshStarts<T extends object>(asked: unknown, cwd: string, isolated: boolean, create: Create<T>, tell: (base: StartBase) => void, log: (line: string) => void): Create<T> {
  if (!asked) return create;
  const look = (at: string, name: string | null) => freshStart(at, name, asked).catch((e) => {
    log(`[START] could not start ${name ?? at} from a fresh origin: ${e instanceof Error ? e.message : e}`);
    return null;
  });
  if (!isolated) void look(cwd, null).then((base) => { if (base?.old) tell(base); });
  return async (repoRoot, name) => {
    const base = await look(repoRoot, name);
    const made = await create(repoRoot, name);
    if (base && !("error" in made)) {
      log(`[START] ${name} starts from ${base.seed?.base.slice(0, 10)}${base.old ? `: ${base.old}` : ""}`);
      tell(base);
    }
    return made;
  };
}

/**
 * Fetch origin's default branch for a start in `cwd`, and make `worktree`'s branch (codecast/<worktree>) at it, which the
 * worktree made next checks out. `worktree` is null for a start in the checkout itself, whose files and branch stay as
 * they are. Null when there is nothing to do or say: a folder outside git or with no origin, or a worktree made before.
 */
export async function freshStart(cwd: string, worktree: string | null, asked: unknown, now = Date.now()): Promise<StartBase | null> {
  const root = await read(cwd, "rev-parse", "--show-toplevel");
  const branch = `codecast/${worktree}`;
  if (!root || (worktree && await read(root, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`))) return null;
  const ref = await defaultRefAsync(root);
  if (!ref) return null;
  const [remote, ...rest] = ref.split("/");
  const dir = (await gitCommonDir(root)) ?? root;
  const run = fetchRemote(root, ["--quiet", remote!, rest.join("/")], { env: gitEnvFor(root), config: NO_CLEANUP, stop: () => fetchStopped(root, dir) });
  const res = await waitAtMost(run, MAIN_WAIT_MS);
  const failed = !res ? `origin took longer than ${MAIN_WAIT_MS / 1000} seconds to answer` : res.ok ? null : whyOf(res.stderr);

  const base = await read(root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
  const from = worktree ? base : await read(root, "rev-parse", "HEAD");
  if (!base || !from) return null;
  if (worktree) await execFileAsync("git", ["-C", root, "branch", "--no-track", branch, base], { timeout: 30_000 });
  const behind = worktree ? 0 : Number(await read(root, "rev-list", "--count", `HEAD..${ref}`));
  const at = Number(await read(root, "show", "-s", "--format=%ct", from)) * 1000;
  const commit = `commit ${from.slice(0, 10)} from ${new Date(at).toISOString().slice(0, 10)}, ${ageOf(now - at)} old`;
  const said = [
    ...(failed ? [`This machine could not fetch ${ref} (${failed}), so this session's code may be old: it starts from ${commit}.`] : []),
    ...(behind ? [`The checkout this session works in is at ${commit}, ${behind} commit${behind === 1 ? "" : "s"} behind ${ref}${failed ? " as it was last fetched" : ""}.`] : []),
  ];
  return {
    ...(worktree ? { seed: { source: "origin_main", base, ...(asked === "origin_main" ? {} : { reason: "no laptop with this folder could send its checkout" }) } } : {}),
    ...(said.length ? { old: `${said.join(" ")} Before relying on it, check whether ${ref} has moved.` } : {}),
  };
}
