/**
 * The first prune after a hold. While a machine is held its fetches keep every name of origin (gitPlane.ts), so the
 * first pruning fetch afterwards would drop at once every branch deleted on origin meanwhile, and a later clean-up
 * could take the commits only those names kept. Before that prune each such name is stored under
 * refs/codecast/gone/<branch>/<short sha>, which no fetch prunes, no plain push, --all or --tags sends, and no check of
 * "is it pushed" reads as a remote (destroyGuard.ts, hostDiskSweep.ts): its commits stay unpushed and on this machine.
 *
 * Per repository one stamp in its shared git directory says when its names were last saved completely, as the moment
 * before origin was asked. A save is due whenever that stamp is missing, not later than the last hold seen
 * (ownReservation.ts lastHoldSeen), or in the future (a clock set back). Nothing is read from git's error text: origin's
 * branches come from ls-remote, ours from for-each-ref, and every step is judged by its exit code and read back.
 *
 * While no fetch may prune at all (gitFetch.ts `pruning`) the names are saved all the same, and each fetch notes that it
 * dropped none: the first prune afterwards saves first on every machine, held before or not.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execFile } from "../proc.js";
import { promisify } from "node:util";
import { writeFileAtomic } from "../fsAtomic.js";
import { pruning } from "../gitFetch.js";
import { lastHoldSeen } from "./ownReservation.js";

const execFileAsync = promisify(execFile);

export const GONE_REFS = "refs/codecast/gone/";
const ORIGIN = "refs/remotes/origin/";

const stampFile = (commonDir: string) => path.join(commonDir, "codecast", "gone-saved.json");

function readStamp(commonDir: string): number | null {
  try {
    const at = JSON.parse(fs.readFileSync(stampFile(commonDir), "utf-8"))?.at;
    return typeof at === "number" ? at : null;
  } catch {
    return null;
  }
}

/** `git -C cwd <args>`'s output, or null when it exits other than 0. */
async function gitOut(cwd: string, args: string[], env?: NodeJS.ProcessEnv, timeout = 30_000): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf-8", timeout, maxBuffer: 32 * 1024 * 1024, env: { ...(env ?? process.env), GIT_TERMINAL_PROMPT: "0" } });
    return String(stdout);
  } catch {
    return null;
  }
}

/** This repository's names of origin's branches and their commits, or null when git cannot list them. */
export async function originNames(cwd: string): Promise<Map<string, string> | null> {
  const out = await gitOut(cwd, ["for-each-ref", "--format=%(objectname) %(refname)", ORIGIN]);
  if (out === null) return null;
  const names = new Map<string, string>();
  for (const line of out.split("\n")) {
    const [sha, ref] = line.split(" ");
    if (sha && ref?.startsWith(ORIGIN) && ref !== `${ORIGIN}HEAD`) names.set(ref.slice(ORIGIN.length), sha);
  }
  return names;
}

/** The branches origin has now, or null when it does not answer. */
async function originBranches(cwd: string, env?: NodeJS.ProcessEnv): Promise<Set<string> | null> {
  const out = await gitOut(cwd, ["ls-remote", "--heads", "origin"], env, 60_000);
  if (out === null) return null;
  return new Set(out.split("\n").map((l) => l.split("\t")[1] ?? "").filter((r) => r.startsWith("refs/heads/")).map((r) => r.slice("refs/heads/".length)));
}

/** Store `name` at `sha` under refs/codecast/gone, and read it back. False when it is not there afterwards. */
async function store(cwd: string, name: string, sha: string): Promise<boolean> {
  const ref = `${GONE_REFS}${name}/${sha.slice(0, 12)}`;
  const there = (await gitOut(cwd, ["rev-parse", "--verify", "--quiet", ref]))?.trim();
  if (there === sha) return true;
  if (there) return false;
  if ((await gitOut(cwd, ["update-ref", ref, sha, ""])) === null) return false;
  return (await gitOut(cwd, ["rev-parse", "--verify", "--quiet", ref]))?.trim() === sha;
}

/** While no fetch may prune (gitFetch.ts `pruning`), every one of them says so here, so that the first prune afterwards saves first, on a machine never held too. */
const keptFile = (commonDir: string) => path.join(commonDir, "codecast", "gone-kept.json");

/** When a fetch last kept what it could have pruned; null when none did. One that cannot be read counts as now: the names are saved again. */
function lastKept(commonDir: string): number | null {
  try {
    const at = JSON.parse(fs.readFileSync(keptFile(commonDir), "utf-8"))?.at;
    return typeof at === "number" ? at : Infinity;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : Infinity;
  }
}

function writeAt(file: string, at: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify({ at }));
}

export interface PrunePlan {
  /** Whether every name a hold kept is stored. When not, the fetch starts none of git's clean-up either, and main still moves. */
  saved: boolean;
  /** Whether this fetch may prune: the names are saved, and any fetch may (gitFetch.ts `pruning`). */
  prune: boolean;
  /** After a fetch that ran, whether it succeeded or not (git prunes before it downloads): store any name that vanished between the save and the prune, or note that none was pruned. */
  after: () => Promise<void>;
}

const nothing = async () => {};
const said = new Set<string>();

/** Test hook: forget which failures were said. */
export function resetGoneNamesState(): void {
  said.clear();
}

/**
 * Whether the fetch of the repository at `cwd` (shared git directory `commonDir`) may prune now, after saving its names
 * when a save is due. A machine never held, whose fetches always pruned, prunes as before and asks origin nothing more. `ask: false` never asks
 * origin, so a save that is due means no prune this time.
 */
export async function planPrune(cwd: string, commonDir: string, deps: { log: (line: string) => void; /** Asked before anything is written: why this repository is left alone now, or null. */ stop?: () => Promise<string | null>; env?: NodeJS.ProcessEnv; now?: number; ask?: boolean; branches?: (cwd: string, env?: NodeJS.ProcessEnv) => Promise<Set<string> | null> }): Promise<PrunePlan> {
  const last = lastHoldSeen(cwd, commonDir);
  const kept = pruning.allowed ? lastKept(commonDir) : null;
  const fail = (why: string): PrunePlan => {
    if (!said.has(`${commonDir}\0${why}`)) deps.log(`[GITPLANE] names of origin's deleted branches in ${commonDir} not saved (${why}); no prune until they are`);
    said.add(`${commonDir}\0${why}`);
    return { saved: false, prune: false, after: nothing };
  };
  const noteKept = async () => {
    try { writeAt(keptFile(commonDir), Date.now()); } catch (err) { fail(`that none was pruned could not be written: ${(err as NodeJS.ErrnoException).code ?? "error"}`); }
  };
  const saved: PrunePlan = { saved: true, prune: pruning.allowed, after: pruning.allowed ? nothing : noteKept };
  if (last === null && kept === null) return saved;
  if (last === "unreadable") return fail(`the record of holds cannot be read`);
  const askedAt = deps.now ?? Date.now();
  const stamp = readStamp(commonDir);
  // Saved since the last hold: this prune is an ordinary one.
  if (stamp !== null && stamp > Math.max(last ?? 0, kept ?? 0) && stamp <= askedAt) return saved;
  if (deps.ask === false) return { saved: false, prune: false, after: nothing };
  const before = await originNames(cwd);
  if (!before) return fail("its names of origin cannot be listed");
  // Any name that went between origin's answer and the prune, stored from what it named just before.
  const after = async () => {
    const now = await originNames(cwd);
    for (const [name, sha] of before) if (now && !now.has(name) && !(await store(cwd, name, sha))) fail(`origin/${name} at ${sha} could not be stored after the prune`);
  };
  const heads = await (deps.branches ?? originBranches)(cwd, deps.env);
  if (!heads) return fail("origin did not answer which branches it has");
  if (await deps.stop?.()) return { saved: false, prune: false, after: nothing };
  for (const [name, sha] of before) {
    if (heads.has(name)) continue;
    if (!(await store(cwd, name, sha))) return fail(`origin/${name} could not be stored`);
  }
  try {
    writeAt(stampFile(commonDir), askedAt);
  } catch (err) {
    return fail(`its stamp could not be written: ${(err as NodeJS.ErrnoException).code ?? "error"}`);
  }
  for (const key of [...said]) if (key.startsWith(`${commonDir}\0`)) said.delete(key);
  return pruning.allowed ? { saved: true, prune: true, after } : saved;
}
