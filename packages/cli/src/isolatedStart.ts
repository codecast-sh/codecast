/**
 * An isolated session (`cast spawn --isolated`, a line station's hand) runs only in a worktree of its own: in the
 * checkout it was made from, a line hand edits and commits on that checkout's branch, and its git reaches whatever
 * else the checkout holds. On Nov 30 the Union line hosts' disks filled while ~800 Build stations started at once.
 * Their hands began in the run's main checkout with no worktree and their brief typed in, which is how a delivery
 * starts a blank session for a conversation with none; they made worktrees by hand, and git run where those were
 * half made reset the main checkout to origin/main three times on Dec 1 (Union ct-104207).
 *
 * Line-5's log for one of them (ct-73144) shows no start at all: delivery waited 12 s for a start_session, found no
 * session to resume, and "Started fresh session ... in the run's main checkout".
 *
 * So the run's runner, on the machine its hand runs on, records which worktree the hand runs in as soon as it spawns
 * it (runner.ts spawnHand), as a start does before making one; a start that cannot make it is refused; and a delivery
 * or resume never runs that conversation anywhere but inside that worktree. A resume that finds the worktree gone makes
 * it again at the same path, on its own branch when that is still there (isolatedResumeCwd); a delivery to a
 * conversation that never started holds the message until it is started.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { codecastPath } from "./codecastDir.js";
import { diskFullFailReason } from "./diskFull.js";
import { folderFetchGate } from "./folderFetchGate.js";
import { writeFileAtomic } from "./fsAtomic.js";
import { execFileSync } from "./proc.js";
import { WORKTREES_DIR } from "./workspace/trash.js";
import { halfMadeWorktree, ownCheckout, type WorktreeResult } from "./worktreeLegacy.js";

/** A start this old no longer holds its conversation: any later start records it again. */
const KEEP_MS = 30 * 86_400_000;

/** This daemon's own starts, for when the file cannot be written (the full disk that refused the worktree). */
const recorded = new Map<string, string>();

/** Why each conversation's last isolated start here was refused, for the delivery held behind it to repeat. */
const refusals = new Map<string, string>();

type Starts = Record<string, { worktree: string; at: number }>;

function startsFile(): string {
  return codecastPath("isolated-starts.json");
}

function readStarts(): Starts {
  try {
    const raw = JSON.parse(fs.readFileSync(startsFile(), "utf-8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Starts) : {};
  } catch {
    return {};
  }
}

/** Remember that `conversationId` runs in the worktree `name` on this machine. */
export function recordIsolatedStart(conversationId: string, name: string, now = Date.now()): void {
  recorded.set(conversationId, name);
  const kept = Object.entries(readStarts()).filter(([, s]) => s && now - s.at < KEEP_MS);
  try {
    fs.mkdirSync(path.dirname(startsFile()), { recursive: true });
    writeFileAtomic(startsFile(), JSON.stringify({ ...Object.fromEntries(kept), [conversationId]: { worktree: name, at: now } }));
  } catch {
    // Held in memory until this daemon restarts.
  }
}

/** The worktree a start on this machine gave the conversation, or null for one that runs where it was started. */
export function isolatedStartOf(conversationId: string): string | null {
  return recorded.get(conversationId) ?? readStarts()[conversationId]?.worktree ?? null;
}

/**
 * The checkout the worktree `name` was made from, when `top` already is that worktree, else null. A cloud spawn makes
 * the worktree over ssh and then starts the session in it, and under a definition that isolates (`--as implementer`)
 * that start is an isolated one too: making `name` inside it was refused by git, its branch being checked out (ct-117011).
 */
function checkoutOfWorktree(top: string, name: string): string | null {
  const at = `${path.sep}${path.join(WORKTREES_DIR, name)}`;
  return top.endsWith(at) && linkedWorktree(top) ? top.slice(0, -at.length) : null;
}

/**
 * The worktree an isolated start runs in, made (or found whole) by `create` in the checkout `cwd` belongs to, or why
 * it cannot be, which refuses the start. A start already placed in that worktree keeps it. A folder outside git has nothing to isolate from and starts where it is (null).
 */
export async function isolatedWorktree(
  cwd: string,
  name: string,
  conversationId: string | undefined,
  create: (repoRoot: string, name: string) => Promise<WorktreeResult | { error: string }>,
): Promise<WorktreeResult | { error: string } | null> {
  let root: string;
  try {
    root = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (err) {
    const said = String((err as { stderr?: unknown }).stderr ?? "").trim();
    if (/not a git repository/i.test(said)) return null;
    return { error: `could not read the checkout at ${cwd} to make worktree ${name}: ${said.split("\n")[0] || (err as Error).message}` };
  }
  if (conversationId) recordIsolatedStart(conversationId, name);
  root = checkoutOfWorktree(root, name) ?? root;
  const made = await create(root, name);
  if (!("error" in made)) {
    if (conversationId) refusals.delete(conversationId);
    return made;
  }
  const said = `could not make worktree ${name}: ${made.error}`;
  const error = diskFullFailReason(root, said) ?? said;
  if (conversationId) refusals.set(conversationId, error);
  return { error };
}

/** Why a delivery may not start `conversationId` blank here: it runs only in a worktree its start makes. */
export function blankStartRefusal(conversationId: string): string | null {
  const name = isolatedStartOf(conversationId);
  return name ? refusals.get(conversationId) ?? `it runs only in its worktree ${name}, which a delivery cannot make` : null;
}

/**
 * Where a resume placed at `local` runs `conversationId`: there, unless an isolated start gave it a worktree. Then only
 * inside that worktree, made again by `create` when it is gone whole from where the session ran (`recorded`); null when
 * it cannot be. Refusing instead left the session unreachable for good: the disk sweep took jx7f43r's worktree on
 * 2026-12-21, and seven messages to it failed about 4,500 deliveries in five hours. Deliveries retry every few seconds
 * and a failed attempt can hold the daemon for five, so a conversation's resumes share one attempt, and a failed one is
 * not made again for a minute (remakeFailure says why it failed).
 */
export async function isolatedResumeCwd(
  conversationId: string | undefined,
  recorded: string | undefined,
  local: string,
  create: CreateWorktree,
  log: (line: string) => void,
): Promise<string | null> {
  // Before the look at the folder: a tree still being set up already looks whole to git.
  const running = conversationId ? remakes.get(conversationId) : undefined;
  if (running) return running;
  if (resumableIn(conversationId, local)) {
    if (conversationId) forgetRemakeFailure(conversationId);
    return local;
  }
  const name = conversationId ? isolatedStartOf(conversationId) : null;
  if (!conversationId || !name || !recorded) return null;
  const at = `${path.sep}${path.join(WORKTREES_DIR, name)}`;
  const end = recorded.indexOf(at) + at.length;
  // Only the tree the session itself recorded is made again. One recorded elsewhere still runs in its own where that stands.
  if (end < at.length || (recorded.length > end && recorded[end] !== path.sep)) return standingTree(conversationId, name, local);
  const repoRoot = recorded.slice(0, end - at.length);
  if (ownCheckout(recorded.slice(0, end))) {
    // Its worktree stands whole, so there is nothing to make: this resume was pointed somewhere else, and is refused.
    forgetRemakeFailure(conversationId);
    return null;
  }
  if (remakeFailures.blocked(remakeKey(conversationId)) || !ownCheckout(repoRoot)) return null;
  log(`[WORKTREE] ${name} is gone and ${conversationId.slice(0, 12)} runs only there; making it again`);
  const run = remakeWorktree(repoRoot, name, create)
    .catch((err) => ({ error: err instanceof Error ? err.message : String(err) }))
    .then((made) => {
      const cwd = "error" in made ? null : fs.existsSync(recorded) ? recorded : made.worktreePath;
      if (cwd && resumableIn(conversationId, cwd)) {
        forgetRemakeFailure(conversationId);
        return cwd;
      }
      const said = "error" in made ? made.error : `git does not see ${made.worktreePath} as its worktree`;
      const why = diskFullFailReason(repoRoot, said) ?? said;
      remakeFailures.fail(remakeKey(conversationId), `This session runs only in its own worktree ${name}, which is gone and could not be made again: ${why}`);
      log(`[WORKTREE] could not make ${name} again: ${why}`);
      return null;
    })
    .finally(() => remakes.delete(conversationId));
  remakes.set(conversationId, run);
  return run;
}

/**
 * The conversation's own worktree `name` in the repository `local` belongs to, when it stands whole there. A session's
 * recorded folder can leave its worktree: a Codex session that worked in the main checkout's folder and was then
 * switched to Claude had every message refused for hours while its worktree stood ready (jx787t2, 2026-12-24).
 */
function standingTree(conversationId: string, name: string, local: string): string | null {
  try {
    const common = execFileSync("git", ["-C", local, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const tree = path.join(path.dirname(common), WORKTREES_DIR, name);
    return resumableIn(conversationId, tree) ? tree : null;
  } catch {
    return null;
  }
}

type CreateWorktree = (repoRoot: string, name: string) => Promise<WorktreeResult | { error: string }>;

const remakes = new Map<string, Promise<string | null>>();
const remakeFailures = folderFetchGate(60_000);
const remakeKey = (conversationId: string) => `${conversationId}\0worktree`;

/** Why the conversation's worktree could not be made again, for the refusal its person reads. */
export const remakeFailure = (conversationId: string): string | undefined => remakeFailures.reason(remakeKey(conversationId));
/** Let the next resume try again at once (an explicit restart). */
export const forgetRemakeFailure = (conversationId: string): void => remakeFailures.forgetConversation(conversationId);

/** The removed worktree `name` made again: on its own branch with its commits, or a new branch when none is left. */
async function remakeWorktree(repoRoot: string, name: string, create: CreateWorktree): Promise<WorktreeResult | { error: string }> {
  const tree = path.join(repoRoot, WORKTREES_DIR, name);
  if (fs.existsSync(tree)) return { error: halfMadeWorktree(tree, name) };
  const branch = `codecast/${name}`;
  const { branchForRemovedTree } = await import("./workflow/runWorktree.js");
  if ((await branchForRemovedTree(repoRoot, branch)) === "taken") return { error: `its branch ${branch} is checked out in another worktree` };
  return create(repoRoot, name);
}

/** Whether `top` is a whole linked worktree: its .git is a file, where the checkout it was made from holds a directory. */
function linkedWorktree(top: string): boolean {
  return !!fs.statSync(path.join(top, ".git"), { throwIfNoEntry: false })?.isFile() && ownCheckout(top);
}

/** Whether a resume may run `conversationId` in `cwd`: inside its own whole worktree, for one an isolated start gave one. */
export function resumableIn(conversationId: string | undefined, cwd: string): boolean {
  const name = conversationId ? isolatedStartOf(conversationId) : null;
  if (!name) return true;
  try {
    const top = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return path.basename(top) === name && linkedWorktree(top);
  } catch {
    return false;
  }
}
