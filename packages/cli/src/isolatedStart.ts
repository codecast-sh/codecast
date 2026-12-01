/**
 * An isolated session (`cast spawn --isolated`, a line station's hand) runs only in a worktree of its own: in the
 * checkout it was made from, a line hand edits and commits on that checkout's branch, and its git reaches whatever
 * else the checkout holds. On Nov 30 the Union line hosts' disks filled while ~800 Build stations started at once.
 * Their hands began in the run's main checkout with no worktree and their brief typed in, which is how a delivery
 * starts a blank session for a conversation with none; they made worktrees by hand, and git run where those were
 * half made reset the main checkout to origin/main three times on Dec 1 (Union ct-104207).
 *
 * Line-5's log for one of them (ct-73144) shows no start at all: delivery waited 12 s for a start_session, found no
 * session to resume, and "Started fresh session ... in /home/ubuntu/work/union-mobile/outreach".
 *
 * So the run's runner, on the machine its hand runs on, records which worktree the hand runs in as soon as it spawns
 * it (runner.ts spawnHand), as a start does before making one; a start that cannot make it is refused; and a delivery
 * or resume never runs that conversation anywhere but inside that worktree: it holds the message until the
 * conversation is started again.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { codecastPath } from "./codecastDir.js";
import { diskFullFailReason } from "./diskFull.js";
import { writeFileAtomic } from "./fsAtomic.js";
import { execFileSync } from "./proc.js";
import { ownCheckout, type WorktreeResult } from "./worktreeLegacy.js";

/** A start this old no longer holds its conversation: any later start records it again. */
const KEEP_MS = 30 * 86_400_000;

/** This daemon's own starts, for when the file cannot be written (the full disk that refused the worktree). */
const recorded = new Map<string, string>();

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
 * The worktree an isolated start runs in, made (or found whole) by `create` in the checkout `cwd` belongs to, or why
 * it cannot be, which refuses the start. A folder outside git has nothing to isolate from and starts where it is (null).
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
  const made = await create(root, name);
  if (!("error" in made)) return made;
  const said = `could not make worktree ${name}: ${made.error}`;
  return { error: diskFullFailReason(root, said) ?? said };
}

/** Why a delivery may not start `conversationId` blank here: it runs only in a worktree its start makes. */
export function blankStartRefusal(conversationId: string): string | null {
  const name = isolatedStartOf(conversationId);
  return name ? `it runs only in its worktree ${name}, which a delivery cannot make` : null;
}

/** Whether a resume may run `conversationId` in `cwd`: inside its own whole worktree, for one an isolated start gave one. */
export function resumableIn(conversationId: string | undefined, cwd: string): boolean {
  const name = conversationId ? isolatedStartOf(conversationId) : null;
  if (!name) return true;
  try {
    const top = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    // A linked worktree's .git is a file; the checkout it was made from holds a .git directory.
    return path.basename(top) === name && fs.statSync(path.join(top, ".git")).isFile() && ownCheckout(top);
  } catch {
    return false;
  }
}
