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
import { readSyncScope } from "../cloud/syncScope.js";
import { execFileAsync } from "../proc.js";
import { WORKSPACES_STATE_DIR } from "./contract.js";

/** What agent programs keep for themselves in their folder: sessions, caches, logins, worktrees. */
const PROGRAMS_OWN = CONTEXT_DENYLIST.filter((p) => AGENT_CONTEXT_ROOTS.some((root) => p.startsWith(`${root}/`)));

const recordPath = (repoRoot: string, name: string) => path.join(repoRoot, WORKSPACES_STATE_DIR, name, "agent-files.json");

/** A file's content, or where a link points; null when neither is there. */
function stamp(file: string): string | null {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) return `link:${fs.readlinkSync(file)}`;
  return st?.isFile() ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null;
}

/**
 * What a repository inside an agent's folder holds beyond its files: where its refs and its index stand, and every
 * commit its reflogs still reach. Its files are listed on their own. Throws when git cannot read it.
 */
async function repositoryStamp(dir: string): Promise<string> {
  // The ceiling keeps git from answering for the worktree around a repository it cannot open.
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_CEILING_DIRECTORIES: path.dirname(fs.realpathSync(dir)) };
  const read = async (...args: string[]) => (await execFileAsync("git", ["-C", dir, ...args], { encoding: "utf-8", timeout: 30_000, maxBuffer: 256 * 1024 * 1024, env })).stdout;
  const said = [await read("for-each-ref"), await read("rev-list", "--no-walk", "--all", "--reflog"), await read("ls-files", "-s"), await read("rev-parse", "--verify", "--quiet", "HEAD").catch(() => "")];
  return `repo:${createHash("sha256").update(said.join("\0")).digest("hex")}`;
}

const stampOf = async (root: string, rel: string) => (rel.endsWith("/") ? repositoryStamp(path.join(root, rel)) : stamp(path.join(root, rel)));

/** Every agent file git may not track, and each repository among them as its folder with a slash. */
async function agentFiles(worktree: string): Promise<string[]> {
  const { agentFiles = [], unreadable } = await runSide<SnapshotResult>({ op: "snapshot", cwd: worktree, scope: readSyncScope(worktree), listOnly: true, agentOwn: PROGRAMS_OWN });
  if (unreadable) throw new Error(`cannot read ${unreadable[0]}`);
  return agentFiles.sort();
}

/** Write down the agent files a new worktree starts with. */
export async function recordAgentFiles(repoRoot: string, name: string, worktree: string): Promise<void> {
  const brought: Record<string, string | null> = {};
  for (const rel of await agentFiles(worktree)) brought[rel] = await stampOf(worktree, rel);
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
  const only: string[] = [];
  for (const rel of await agentFiles(worktree)) {
    if (tracked.has(rel)) continue;
    const [was, main] = [brought[rel], await stampOf(repoRoot, rel).catch(() => null)];
    if (/(?:^|\/)\.claude\/settings(?:\.local)?\.json$/.test(rel) && (was || main || rel.endsWith(".local.json"))) continue;
    const now = await stampOf(worktree, rel);
    if (now !== null && now !== was && now !== main) only.push(rel);
  }
  return only;
}
