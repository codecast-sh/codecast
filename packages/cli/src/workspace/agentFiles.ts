/**
 * The agent files of a worktree (instructions, skills, .mcp.json) git does not track. A snapshot leaves them to the
 * home mirror without naming them, and the mirror only sends, so one an agent writes in a cloud worktree is nowhere
 * else. The start writes down what it brought; the cleanup (worktreeGc.ts) counts anything past that as work.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFile } from "../atomicWrite.js";
import { AGENT_CONTEXT_ROOTS, CONTEXT_DENYLIST } from "../cloud/mirror/discovery.js";
import { runSide, type SnapshotResult } from "../cloud/syncSide.js";
import { WORKSPACES_STATE_DIR } from "./contract.js";

/** What agent programs keep for themselves in their folder: sessions, caches, logins, worktrees. */
const PROGRAMS_OWN = CONTEXT_DENYLIST.filter((p) => AGENT_CONTEXT_ROOTS.some((root) => p.startsWith(`${root}/`)));
const REBUILT = new Set(["node_modules", ".git", "__pycache__", ".trash"]);

const recordPath = (repoRoot: string, name: string) => path.join(repoRoot, WORKSPACES_STATE_DIR, name, "agent-files.json");

/** A file's content, or where a link points; null when neither is there. */
function stamp(file: string): string | null {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) return `link:${fs.readlinkSync(file)}`;
  return st?.isFile() ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null;
}

/** Every file at and under `rel`, without what an agent program keeps for itself. */
function* filesUnder(worktree: string, rel: string): Generator<string> {
  const st = fs.lstatSync(path.join(worktree, rel), { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isDirectory()) {
    if (!/\.(?:lock|pid|sock)$/.test(rel) && path.basename(rel) !== ".DS_Store") yield rel;
    return;
  }
  for (const name of fs.readdirSync(path.join(worktree, rel)).sort()) {
    const at = `${rel}/${name}`;
    if (!REBUILT.has(name) && !PROGRAMS_OWN.some((p) => at === p || at.endsWith(`/${p}`))) yield* filesUnder(worktree, at);
  }
}

async function agentFiles(worktree: string): Promise<string[]> {
  const { agentPaths = [] } = await runSide<SnapshotResult>({ op: "snapshot", cwd: worktree, listOnly: true, agentPaths: true });
  return agentPaths.flatMap((rel) => [...filesUnder(worktree, rel)]);
}

/** Write down the agent files a new worktree starts with. */
export async function recordAgentFiles(repoRoot: string, name: string, worktree: string): Promise<void> {
  const brought = Object.fromEntries((await agentFiles(worktree)).map((rel) => [rel, stamp(path.join(worktree, rel))]));
  atomicWriteFile(recordPath(repoRoot, name), JSON.stringify(brought));
}

function readRecord(repoRoot: string, name: string): Record<string, string | null> {
  try { return JSON.parse(fs.readFileSync(recordPath(repoRoot, name), "utf8")); } catch { return {}; }
}

/**
 * Untracked agent files that are not as the start brought them: not as written down, and not the main checkout's,
 * which is where a worktree from before the record got them and where the mirror still sends them. Claude Code writes
 * permissions and settings into .claude/settings*.json itself, so one the start brought is no work when it differs.
 */
export async function agentFilesOnlyIn(repoRoot: string, name: string, worktree: string, tracked: ReadonlySet<string>): Promise<string[]> {
  const brought = readRecord(repoRoot, name);
  return (await agentFiles(worktree)).filter((rel) => {
    if (tracked.has(rel)) return false;
    const [was, main] = [brought[rel], stamp(path.join(repoRoot, rel))];
    if (/(?:^|\/)\.claude\/settings(?:\.local)?\.json$/.test(rel) && (was || main || rel.endsWith(".local.json"))) return false;
    const now = stamp(path.join(worktree, rel));
    return now !== null && now !== was && now !== main;
  });
}
