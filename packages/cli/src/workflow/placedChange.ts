// A flow run placed on another of the user's machines (`cast flow run --device`,
// ct-98920). The whole run goes there: its runner, its worktree and every
// station, in that machine's checkout of the same repository (the server maps
// the folder: convex lib/runDevicePlace.ts). The change reaches it through git:
// the asking machine pushes the change's branch to origin, the run row carries
// the frozen change, and the target's `cast workflow run-daemon` fetches the
// branch, makes the run's worktree on it and leaves change.json where the
// runner reads it, as `cast flow run` does on the asking machine for a local run.
import { GIT_PUSH } from "../gitPush.js";
import * as fs from "node:fs";
import { execFileAsync, spawnSync } from "../proc.js";
import { isBusyReservation, isCiReservation, isOffReservation, isRecordsReservation, normalizeGitOrigin } from "@codecast/shared/contracts";
import { readPlacedChange, writePlacedChange, type FrozenChange } from "./flowChangeFile.js";
import { runLiveVia, type RunLive } from "./liveRuns.js";
import { lineRunDir, nthRunName } from "./runNames.js";
import type { RunHands } from "../lineTrialBranch.js";
import { CHANGE_MIN_CLI } from "@codecast/shared/contracts/codeChange";
import { compareVersions } from "@platform/cli-kit/update";

/** The words that keep a run on the asking machine, whatever default is set. */
const HERE = new Set(["here", "local", "this"]);
/** The placement codecast makes itself (convex lib/anyMachine.ts). */
export const ANY_MACHINE = "any";

export type FlowDeviceConfig = { device?: string; devices?: Record<string, string> };

/**
 * The machine a flow run is placed on, as the person named it: `--device`, else this checkout's repository's default
 * (`flow.device.<owner>/<name>`), else the default for every repository (`flow.device`). Null keeps it on this machine.
 */
export function flowDeviceChoice(explicit: string | undefined, config: FlowDeviceConfig | undefined, origin: string | null): { name: string; from: string } | null {
  const pick = (name: string | undefined, from: string) => (name && !HERE.has(name.trim().toLowerCase()) ? { name: name.trim(), from } : null);
  if (explicit !== undefined) return pick(explicit, "--device");
  const repo = origin ? normalizeGitOrigin(origin) : null;
  const key = repo ? Object.keys(config?.devices ?? {}).find((k) => repoKeyMatches(k, repo)) : undefined;
  if (key) return pick(config!.devices![key], `flow.device.${key}`);
  return pick(config?.device, "flow.device");
}

/** Whether a configured repository key (`owner/name`, or a full origin) names `repo` (a normalized origin, host first). */
export function repoKeyMatches(key: string, repo: string): boolean {
  const k = key.trim().toLowerCase().replace(/\.git$/, "").replace(/\/+$/, "");
  return !!k && (repo === k || repo.endsWith(`/${k}`) || normalizeGitOrigin(key) === repo);
}

/** The checkout's origin URL, or null. */
export function originOf(dir: string): string | null {
  const r = spawnSync("git", ["-C", dir, "remote", "get-url", "origin"], { encoding: "utf-8" });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** The origin a placement is asked with: only the repository's name when codecast picks, since the run keeps it. */
export const placeOrigin = (dir: string, device: string): string | undefined => {
  const origin = originOf(dir);
  return (origin && device === ANY_MACHINE ? normalizeGitOrigin(origin) : origin) ?? undefined;
};

/** What choosing a machine reads of a `devices.listDevices` row. */
export type RunDevice = {
  device_id: string; label?: string | null; display_name?: string | null; hostname?: string | null; online?: boolean; reserved_for?: string | null; /** Known to have no Claude or Codex usage left (convex lib/deviceUsage.ts). */ out_of_usage?: boolean; cli_version?: string | null;
  git_plane?: ReadonlyArray<{ root: string; origin?: string | null; fetch_ok?: boolean; push_ok?: boolean }> | null;
};
const deviceName = (d: RunDevice) => d.display_name || d.label || d.hostname || d.device_id.slice(0, 8);
const checkoutsOf = (d: RunDevice, repo: string) => (d.git_plane ?? []).filter((c) => !!c.origin && normalizeGitOrigin(c.origin) === repo);

/** Why no run of `repo` can start on this machine now, or null. */
export function unfitForRuns(d: RunDevice, repo: string): string | null {
  if (d.online === false) return "is offline";
  if (isRecordsReservation(d) || isCiReservation(d) || isOffReservation(d)) return `is reserved (${d.reserved_for})`;
  const checkouts = checkoutsOf(d, repo);
  return checkouts.length && checkouts.every((c) => c.fetch_ok === false) ? `cannot fetch ${repo}` : null;
}

/** Whether the machine said its pushes to `repo` are refused, in every checkout that said anything. */
const saysNoPush = (d: RunDevice, repo: string): boolean => {
  const said = checkoutsOf(d, repo).flatMap((c) => c.push_ok ?? []);
  return said.length > 0 && !said.includes(true);
};

/**
 * The machine that stands in for a default that cannot take the run: open to any work, and with a completed run in its
 * checkout of `repo` among the recent `runs`, which proves it can fetch, push and start the agents. Of several, the
 * one with usage left, then one not set aside as overloaded, then the fewest runs going.
 */
export function standInDevice<D extends RunDevice>(devices: readonly D[], runs: ReadonlyArray<{ status: string; runner_device?: string | null; project_path?: string | null }>, repo: string): D | null {
  const at = (d: D, status: string) => runs.filter((r) => r.status === status && r.runner_device === d.device_id
    && checkoutsOf(d, repo).some((c) => r.project_path === c.root || r.project_path?.startsWith(`${c.root}/`))).length;
  return devices
    .filter((d) => (!d.reserved_for || isBusyReservation(d)) && !unfitForRuns(d, repo) && at(d, "completed") > 0)
    .sort((a, b) => Number(!!a.out_of_usage) - Number(!!b.out_of_usage) || Number(isBusyReservation(a)) - Number(isBusyReservation(b)) || at(a, "running") - at(b, "running") || at(b, "completed") - at(a, "completed"))[0] ?? null;
}

/** The machine that takes a run from one with no usage left: a stand-in that has some, or null, and the run stays. */
export function roomierDevice<D extends RunDevice>(...of: Parameters<typeof standInDevice<D>>): D | null {
  const other = standInDevice(...of);
  return other?.out_of_usage ? null : other;
}

const behindOriginWords = (branch: string) =>
  `origin's ${branch} has commits this copy lacks, so pushing it would lose them: pull them in (git fetch origin ${branch}, then rebase or merge), or name the pushed branch with --pr, then run this again`;

/**
 * Why pushChangeBranch would refuse the named `branch`, or null; pushes nothing and moves no ref. `own` is the worktree
 * the run takes off the branch first. A hook, or an origin that cannot be reached, only the push finds.
 */
export async function pushRefusalOf(top: string, branch: string, own: string | null): Promise<string | null> {
  const { originCommit, startsFromOrigin } = await import("./originBranch.js");
  const rev = (ref: string) => { const r = spawnSync("git", ["-C", top, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { encoding: "utf-8" }); return r.status === 0 ? r.stdout.trim() : ""; };
  const head = rev(`refs/heads/${branch}`);
  const remote = await originCommit(top, branch);
  if (!head || !remote || head === remote) return null;
  if (spawnSync("git", ["-C", top, "merge-base", "--is-ancestor", remote, head], { stdio: "ignore" }).status === 0) return null;
  return (await startsFromOrigin(top, branch, head, remote, own)) ? null : behindOriginWords(branch);
}

/**
 * Put the change's branch on origin so the target machine can fetch it. Only a branch this run froze from a session's
 * edits is forced: it is the run's own, and each refreeze rewrites it. A branch the person named (or a task's) is
 * pushed as it is, so a copy here that is behind origin is refused rather than overwriting what was pushed there; a
 * pull request's is already on origin.
 */
export function pushChangeBranch(top: string, change: Pick<FrozenChange, "source" | "branch">): string | null {
  if (change.source === "pr") return null;
  if (originHasBranchAt(top, change.branch)) return null;
  const force = change.source === "session" ? "+" : "";
  const r = spawnSync("git", ["-C", top, ...GIT_PUSH, "--quiet", "origin", `${force}refs/heads/${change.branch}:refs/heads/${change.branch}`], { encoding: "utf-8" });
  if (r.status === 0) return null;
  const said = (r.stderr || r.stdout).trim();
  if (!force && /non-fast-forward|fetch first|rejected/i.test(said)) {
    return behindOriginWords(change.branch);
  }
  return `Could not push ${change.branch} to origin, so the other machine cannot fetch the change: ${said.split("\n").pop()}`;
}

/**
 * Whether origin's branch already sits at this checkout's tip. `git push` learns that only after origin advertises every
 * ref it has (16k on codecast's) and checks each against the local object store, which took over 20 minutes on a laptop
 * under IO load and held the run there; `ls-remote` for the one ref answers in seconds.
 */
function originHasBranchAt(top: string, branch: string): boolean {
  const local = spawnSync("git", ["-C", top, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { encoding: "utf-8" });
  if (local.status !== 0 || !local.stdout.trim()) return false;
  const remote = spawnSync("git", ["-C", top, "ls-remote", "origin", `refs/heads/${branch}`], { encoding: "utf-8" });
  return remote.status === 0 && remote.stdout.split(/\s/)[0] === local.stdout.trim();
}

/** Make `branch` free for the run on this machine (runBranch.ts claimRunBranchVia), or throw why not; says what it released. */
export type ClaimBranch = (branch: string) => Promise<string | null>;

/** A child `cast` on the run's machine; `stopped` when it ran out of its wait (flowAcquire.ts acquireWithin). */
export type CastRun = (args: string[], cwd: string) => Promise<{ code: number; out: string; err: string; stopped?: { afterMs: number; doing: string | null } }>;

/**
 * The name a placed run takes on this machine, for its worktree and its directory: `name`, or the first numbered one
 * (nthRunName) free when an earlier run's worktree of that name is on another branch and may not be released. A host
 * that keeps its worktrees refused every second change on a task (ct-116426, ct-122518: each went out under a new task).
 */
export async function runNameHere(projectPath: string, name: string, branch: string, cast: CastRun): Promise<string> {
  const { releaseKeepReason } = await import("../worktreeGc.js");
  for (let n = 1; ; n++) {
    const here = nthRunName(name, n);
    const tree = (await cast(["ws", "path", here], projectPath)).out.trim();
    if (!tree || !fs.existsSync(tree)) return here;
    const on = spawnSync("git", ["-C", tree, "symbolic-ref", "--quiet", "--short", "HEAD"], { encoding: "utf-8" }).stdout.trim();
    if (on === branch || !(await releaseKeepReason(projectPath, tree))) return here;
  }
}

/**
 * On the run's machine, before the runner starts: the change's branch fetched from origin into this checkout, the
 * run's worktree made on it (or an earlier one moved to its tip), and change.json written to the run's directory.
 * Throws with why, which the run fails with; a flow that lands the branch (`placed.lands`) fails here on one with
 * nothing main lacks. Only a run's first start comes here: one resumed after its change landed never asks.
 */
export async function preparePlacedChange(projectPath: string, runDir: string, placed: FrozenChange, cast: CastRun, runId?: string, opts: { ref?: string; hands?: RunHands; claim?: ClaimBranch } = {}): Promise<FrozenChange> {
  if (!fs.existsSync(projectPath)) throw new Error(`The run's checkout ${projectPath} is not on this machine`);
  const { fetchBranch, nothingBeyondMain, UnpushedCommitsError } = await import("./originBranch.js");
  const { writeFrozenChange, acquireFailureWords, acquireStoppedWords } = await loadHelpers();
  // A worktree an earlier run of this change made, read before its branch moves: fetching moves the branch it has
  // checked out, and after that every difference between the old tip and the new one reads as uncommitted there.
  const earlierPath = (await cast(["ws", "path", placed.worktree], projectPath)).out.trim();
  const earlier = earlierPath && fs.existsSync(earlierPath) ? earlierPath : null;
  // Whether that tree may be set aside is asked before the branch is claimed or fetched, so a refusal leaves both alone.
  if (earlier) await (await import("./freezeChecks.js")).checkEarlierTree(placed.worktree, earlier, placed.branch, [placed.tip], opts.ref ?? placed.worktree, projectPath, opts.hands);
  // One on another branch (an earlier run's) keeps it there and is released (putChangeInWorktree).
  if (earlier && spawnSync("git", ["-C", earlier, "symbolic-ref", "--quiet", "--short", "HEAD"], { encoding: "utf-8" }).stdout.trim() === placed.branch) {
    const dirty = spawnSync("git", ["-C", earlier, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf-8" }).stdout.trim();
    if (dirty) throw new Error(`The run's worktree ${earlier} holds uncommitted work from an earlier run; finish or clear it before running this change again`);
  }
  // The branch is this run's alone on this machine too, as `cast flow run` makes it on the asking one: a clean worktree
  // an ended run left holding it here is released, anything else refuses with why (runBranch.ts claimRunBranch). The
  // asking machine claimed only its own trees, so an earlier run's tree here failed the start (jx74kqazb:515).
  const freed = await opts.claim?.(placed.branch);
  if (freed) console.log(freed);
  let tip: string;
  try {
    tip = await fetchBranch(projectPath, placed.branch);
  } catch (err) {
    if (err instanceof UnpushedCommitsError) throw err;
    throw new Error(`Could not fetch ${placed.branch} from origin into ${projectPath}: ${err instanceof Error ? err.message.trim().split("\n").pop() : err}`);
  }
  // Asked while the worktree is made: origin names every ref it has before it answers a push, 16 seconds on a repository
  // with 54,000 of them.
  const noPush = placed.lands ? pushDenied(projectPath, placed.branch, tip) : Promise.resolve(null);
  const nothing = placed.lands ? await nothingBeyondMain(projectPath, placed.branch, tip) : null;
  if (nothing) throw new Error(nothing);
  // Origin held this tip: without that on record, the first fix sent back had the whole frozen change replayed onto it
  // as the worktree's own work (flowChange.ts branchCarry, ct-116871).
  const change: FrozenChange = { ...placed, tip, remote_tip: tip, pushed: true, ...(runId ? { run: runId } : {}) };
  const { putChangeInWorktree } = await import("./flowChange.js");
  await putChangeInWorktree(projectPath, change.worktree, earlier, change, opts.ref ?? change.worktree, async () => {
    // No port: no station of a change runs a dev server of its own, and `cast dev` takes a free one if asked (ct-101923).
    const ws = await cast(["ws", "acquire", change.worktree, "--branch", change.branch, "--skip-pool", "--no-ports", "--json"], projectPath);
    if (ws.stopped) throw new Error(acquireStoppedWords(change.worktree, ws.stopped));
    if (ws.code !== 0) throw new Error(acquireFailureWords(change.worktree, ws.out, ws.err));
    const { madeCopy, markRunCopy } = await import("./runOwnCopy.js");
    markRunCopy(projectPath, runId, madeCopy(ws.out));
  }, opts.hands);
  const denied = await noPush;
  // The tree stays: another session may have taken that name meanwhile, and what it holds is not read here. The next start
  // that needs the branch on this machine releases a clean one an ended run left (`claim` above).
  if (denied) throw new Error(`This machine cannot push to origin, so the change could not land from here (${denied}).`);
  writeFrozenChange(runDir, change);
  return change;
}

/**
 * preparePlacedChange under a name this machine has free (runNameHere). Where a worktree that must stay holds the change's
 * branch, the run goes on from the same commit on a branch of its own: `move` has the server put the change on it
 * (changes.md rule 4). That worktree, its files and its branch are left as they are. Every restart on such a machine
 * failed before (chg-5, Dec 31). Where the change cannot move, what is said is why the worktree stays, then why not.
 */
export async function startPlacedChange(projectPath: string, placed: FrozenChange, cast: CastRun, runId: string, opts: { ref?: string; hands?: RunHands; claim?: ClaimBranch; move: (branch: string) => Promise<void> }): Promise<FrozenChange> {
  const { KeptTreeError } = await import("./freezeChecks.js");
  const { UnpushedCommitsError } = await import("./originBranch.js");
  const name = placed.worktree;
  const start = async () => {
    placed.worktree = await runNameHere(projectPath, name, placed.branch, cast);
    return preparePlacedChange(projectPath, lineRunDir(projectPath, placed.worktree), placed, cast, runId, opts);
  };
  try {
    return await start();
  } catch (err) {
    if (!(err instanceof KeptTreeError)) throw err;
    const held = placed.branch;
    try {
      const own = await pushOwnBranch(projectPath, held);
      await opts.move(own);
      placed.branch = own;
    } catch (why) {
      // Said alone: another machine, which the kept worktree's words offer, would leave those commits out too.
      if (why instanceof UnpushedCommitsError) throw why;
      throw new Error(`${err.message}. The change could not go on from a branch of its own either: ${why instanceof Error ? why.message : why}`);
    }
    console.log(`${held} is held by a worktree that must stay, so this change goes on from origin's commit of it on ${placed.branch}. What is uncommitted in that worktree stays there`);
    return start();
  }
}

/**
 * Put origin's tip of `branch` on origin under the first numbered name (nthRunName) nothing else has, and return that name.
 * The branch itself does not move, here or there. One with commits origin never had refuses first, as fetchBranch does: an
 * ended run's fix may be committed only here, and the new branch would be reviewed and landed without it.
 */
async function pushOwnBranch(projectPath: string, branch: string): Promise<string> {
  const git = (...args: string[]) => spawnSync("git", ["-C", projectPath, ...args], { encoding: "utf-8", timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  const need = (what: string, r: ReturnType<typeof git>) => {
    if (r.status !== 0) throw new Error(`${what} failed (${(r.stderr ?? "").trim().split("\n").pop() || "it ran out of time"})`);
    return r.stdout;
  };
  const onOrigin = (name: string) => need(`Reading ${name} on origin`, git("ls-remote", "origin", `refs/heads/${name}`)).split(/\s/)[0];
  const tip = onOrigin(branch);
  if (!tip) throw new Error(`origin has no ${branch}`);
  need(`Fetching ${branch}`, git("fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", `refs/heads/${branch}`));
  await (await import("./originBranch.js")).refuseUnpushed(projectPath, branch, tip);
  for (let n = 2; ; n++) {
    const own = nthRunName(branch, n);
    if (git("rev-parse", "--verify", "--quiet", `refs/heads/${own}`).status === 0) continue;
    const there = onOrigin(own);
    // At the same commit it is this start's own push, from a try that ended before the change moved.
    if (there && there !== tip) continue;
    if (!there) need(`Pushing ${own}`, git(...GIT_PUSH, "--no-verify", "--quiet", "origin", `${tip}:refs/heads/${own}`));
    return own;
  }
}

/**
 * Origin's refusal of a push from this machine, or null. Only a refusal of access counts: a slow or unreachable origin
 * says nothing. A machine that could fetch and not push ran the whole review before Land found out (ct-121766).
 */
export async function pushDenied(top: string, branch: string, tip: string): Promise<string | null> {
  const r = await execFileAsync("git", ["-C", top, ...GIT_PUSH, "--dry-run", "--no-verify", "--quiet", "origin", `+${tip}:refs/heads/${branch}`], { encoding: "utf-8", timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })
    .then(() => null, (err: { code?: unknown; killed?: boolean; stderr?: string }) => err);
  // git's "correct access rights" line also ends a push that never reached origin.
  if (!r || typeof r.code !== "number" || r.killed || /could not resolve|timed out|connection (refused|reset|closed)|network is unreachable/i.test(r.stderr ?? "")) return null;
  return (r.stderr ?? "").split("\n").find((l) => /permission .*denied|denied to|read[- ]only|access denied|correct access rights|authentication failed|could not read username|returned error: 40[13]/i.test(l))?.trim() ?? null;
}

async function loadHelpers() {
  const { writeFrozenChange } = await import("./flowChangeFile.js");
  const { acquireFailureLine, acquireStoppedLine } = await import("../flowAcquire.js");
  return { writeFrozenChange, acquireFailureWords: acquireFailureLine, acquireStoppedWords: acquireStoppedLine };
}

/** Whether a machine's CLI finds a run by its change, and so can hold one with no task (changes.md CH15). */
export const knowsChanges = (version: string | null | undefined): boolean => !!version && compareVersions(version, CHANGE_MIN_CLI) >= 0;

/**
 * The one machine of the caller's that `name` names (a device id prefix, label or hostname), with whether it is
 * online; exits listing the candidates when it names none or several, and says so when it names a teammate's machine.
 */
export async function resolveOwnDevice(name: string, what = "--device"): Promise<{ device_id: string; name: string; online: boolean; knows_changes: boolean; row: RunDevice; devices: RunDevice[] }> {
  const { convexClient } = await import("../remote/cli.js");
  const { pickOwnDevice } = await import("../migrate/pickDevice.js");
  const { client, token, api } = await convexClient();
  const devices: any[] = await client.query(api.devices.listDevices, { api_token: token });
  const d: any = await pickOwnDevice(devices, name, what, () => client.query(api.devices.listAgentBoxes, { api_token: token }));
  return { device_id: d.device_id, name: deviceName(d), online: d.online !== false, knows_changes: knowsChanges(d.cli_version), row: d, devices };
}

/**
 * `cast flow refreeze <run>`, run by the subject session in its own checkout: its edits frozen again onto the placed
 * run's branch, cut the way a run here cuts them (refreezeOwnChange: what the last freeze held, and what the session
 * wrote since the fix's brief went out at `since`, named by --only or not), and the branch pushed for the run's machine
 * to fetch. The shared tree, its index and HEAD stay untouched. The last freeze is the one recorded here, since the
 * run's row keeps the change it started with. A change main already holds pushes nothing and throws: its earlier freeze
 * sent again would have the run go on with what it held before the fix. `add` names files that join whoever wrote them.
 */
export async function refreezePlacedChange(top: string, placed: FrozenChange, since?: number, placedLive?: RunLive, add: string[] = []): Promise<FrozenChange> {
  if (placed.source !== "session") throw new Error(`This run's change is branch ${placed.branch}: commit the fix there and push it`);
  const { refreezeOwnChange } = await import("./flowChange.js");
  const { lineRunsRoot } = await import("./runDirs.js");
  const runDir = `${lineRunsRoot(top)}/${placed.worktree}`;
  const last = readPlacedChange(runDir);
  const change = await refreezeOwnChange(top, runDir, last?.branch === placed.branch ? last : placed, undefined, since, placedLive, add);
  const missing = add.filter((p) => !change.paths.includes(p) && !change.held.some((h) => h.path === p));
  if (missing.length) throw new Error(`Nothing was sent: ${missing.join(", ")} ${missing.length === 1 ? "has" : "have"} no uncommitted change in ${top}. --add takes a changed file's exact path from the top of the repository`);
  if (change.landed) throw new Error(`This change is already on main at ${change.landed.slice(0, 10)}, so nothing was sent and the run still holds the version from before. It has nothing left to land: end it with \`cast workflow cancel ${placed.run ?? "<run>"} --reason "already on main"\``);
  const refused = pushChangeBranch(top, change);
  if (refused) throw new Error(refused);
  // The branch's new tip is this run's own freeze: the next `cast flow run` here takes it as such (runBranch.ts).
  const sent: FrozenChange = { ...change, pushed: true, ...(placed.run ? { run: placed.run } : {}) };
  writePlacedChange(runDir, sent);
  return sent;
}

/** Codecast's own pick (convex lib/anyMachine.ts), when it says one of its machines can take the run. */
async function pickedByCodecast(repo: string | null, anywhere: ((origin: string) => Promise<any>) | undefined) {
  const place = repo && anywhere ? await anywhere(repo).catch(() => null) : null;
  return place?.project_path ? { device_id: ANY_MACHINE, name: "codecast's machines", from: "picked by codecast", knows_changes: true } : null;
}

/**
 * The machine `cast flow run` places the run on, or null to run here: --device, else the configured default, else, when
 * that default cannot take a run (unfitForRuns) or push a change, any machine codecast picks, which also moves a start that fails, or a
 * stand-in (standInDevice) when codecast finds none; and when the default has no usage left while another has, that one.
 * A machine named with --device is never swapped. With none named or configured, any machine codecast picks (`anywhere` asks whether one can take this graph), and
 * here when none can. Exits with why when no machine can, or when --foreground (which runs here) meets a placement.
 */
export async function runDeviceFor(explicit: string | undefined, config: FlowDeviceConfig | undefined, top: string, foreground: boolean | undefined, recentRuns: () => Promise<any[]>, anywhere?: (origin: string) => Promise<any>, named = resolveOwnDevice): Promise<{ device_id: string; name: string; from: string; knows_changes: boolean } | null> {
  const origin = originOf(top);
  const choice = flowDeviceChoice(explicit, config, origin);
  if (!choice) {
    if (!anywhere || foreground || !origin || explicit !== undefined || config?.device || Object.keys(config?.devices ?? {}).some((k) => repoKeyMatches(k, normalizeGitOrigin(origin) ?? ""))) return null;
    return pickedByCodecast(normalizeGitOrigin(origin), anywhere);
  }
  let target = await named(choice.name, choice.from);
  const repo = origin ? normalizeGitOrigin(origin) : null;
  const unfit = explicit === undefined && repo ? unfitForRuns(target.row, repo) : null;
  if (unfit && !foreground) {
    const any = await pickedByCodecast(repo, anywhere);
    if (any) { console.error(`${target.name} (${choice.from}) ${unfit}, so codecast picks the machine`); return any; }
  }
  // A change could not land from a default that cannot push. Codecast answers only for a flow that carries one; any other runs there.
  const mute = !unfit && !foreground && explicit === undefined && !!repo && saysNoPush(target.row, repo);
  if (mute) {
    const any = await pickedByCodecast(repo, anywhere);
    if (any) { console.error(`${target.name} (${choice.from}) cannot push to ${repo}, so codecast picks the machine`); return any; }
  }
  const spent = !unfit && explicit === undefined && !!repo && !!target.row.out_of_usage;
  const other = unfit ? standInDevice(target.devices, await recentRuns(), repo!) : spent ? roomierDevice(target.devices, await recentRuns().catch(() => []), repo!) : null;
  if (unfit || other) {
    if (!other) { console.error(`${target.name} (${choice.from}) ${unfit}, and no other machine of yours has finished a run of ${repo} lately: name one with --device, or run with --device here`); process.exit(1); }
    console.error(`${target.name} (${choice.from}) ${unfit ?? "has no Claude or Codex usage left"}, so this runs on ${deviceName(other)}`);
    target = { ...target, device_id: other.device_id, name: deviceName(other), online: true, knows_changes: knowsChanges(other.cli_version), row: other };
  }
  const { deviceId } = await import("../remote/device.js");
  if (target.device_id === deviceId()) return null;
  if (foreground) { console.error(`--foreground runs here, and ${choice.from} places the run on ${target.name}: pass --device here to run it here`); process.exit(1); }
  if (!target.online) { console.error(`${target.name} is offline, so the run cannot start there (${choice.from}): bring its daemon back, or run with --device here`); process.exit(1); }
  return { device_id: target.device_id, name: target.name, from: choice.from, knows_changes: target.knows_changes };
}

/** The change sent to the run's machine: its branch pushed to origin, and the change left in a file `cast workflow run --change` reads. Exits with why a push is refused. */
export function handOffPlacedChange(top: string, runDir: string, change: FrozenChange): string {
  change.pushed = true;
  const refused = pushChangeBranch(top, change);
  if (refused) { console.error(refused); process.exit(1); }
  return writePlacedChange(runDir, change);
}

/** `cast flow refreeze <run>`: this session's edits frozen again onto a placed run's branch and pushed (refreezePlacedChange). */
export async function refreezeRunCommand(runId: string, cwd: string, cliPost: (route: string, body: Record<string, any>, opts?: { throwOnError?: boolean }) => Promise<any>, add: string[] = []): Promise<void> {
  const top = (spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf-8" }).stdout ?? "").trim();
  if (!top) { console.error("cast flow refreeze works inside the git checkout the session's edits are in"); process.exit(1); }
  const got = await cliPost("/cli/workflow-runs/get", { run_id: runId }).catch((err: Error) => ({ error: err.message }));
  const placed = got?.run?.placed_change;
  if (!placed) { console.error(got?.error ? `Could not read run ${runId}: ${got.error}` : `Run ${runId} was not placed on another machine: it freezes the session's edits again on its own`); process.exit(1); }
  try {
    // The station waiting on the fix started when its brief went out.
    const at = got.run.node_statuses?.find((n: any) => n.node_id === got.run.current_node_id)?.started_at;
    const change = await refreezePlacedChange(top, { ...placed, run: runId }, typeof at === "number" ? at : undefined, runLiveVia(cliPost), add);
    console.log(`✓ ${change.paths.length} file${change.paths.length === 1 ? "" : "s"} frozen at ${change.tip.slice(0, 10)} on ${change.branch} and pushed; end your turn and the run fetches it`);
    for (const h of change.held) console.log(`  held out: ${h.path} (${h.why})`);
    for (const l of change.left_out ?? []) console.log(`  left out: ${l.path} (${l.why.replace("with --only", "with --add")})`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
