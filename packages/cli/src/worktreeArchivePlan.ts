/**
 * What the host disk sweep would archive if it were on, read without writing anything (`cast ws archive`): the same
 * worktrees, the same "who uses it" questions and the same survey (worktreeArchive.ts surveyTree), and the room it frees.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fetchHostSessions } from "./cloud/hostSessions.js";
import { codecastPath } from "./codecastDir.js";
import { worktreeUse } from "./hostDiskSweep.js";
import { readLiveSessions } from "./hostSweepRun.js";
import { mapLimit, readProcessArgs, readProcessCwds } from "./land/scan.js";
import { spawn } from "./proc.js";
import { enumerateLocalRootsAsync } from "./projectRoots.js";
import { liveRunIdsOf, readLiveRunsOnDevice } from "./workflow/liveRuns.js";
import { TRASH_PREFIX, WORKTREES_DIR } from "./workspace/trash.js";
import { surveyTree } from "./worktreeArchive.js";
import { runTreesInUseVia, type RunTreesInUse } from "./worktreeGc.js";

/** `private`: the files that would be copied outside git, by path in the tree; what they hold is never shown. */
export type PlannedTree = { path: string; archive?: { files: number; bytes: number; idleDays: number; private: string[] }; stays?: string };
type Live = { inUsePaths: string[]; liveSessionIds: Set<string> };

/** The live sessions the server holds on this machine, as the daemon reads them. */
async function readLive(): Promise<Live> {
  const { convexClient } = await import("./remote/convexClient.js");
  const { deviceId } = await import("./remote/device.js");
  const convex = await convexClient({ timeoutMs: 30_000 });
  return readLiveSessions({
    liveSessions: () => fetchHostSessions((name, args) => convex.client.query(name as any, args as any), convex.token, deviceId()),
    conversationOf: () => JSON.parse(fs.readFileSync(codecastPath("conversations.json"), "utf-8")) as Record<string, string>,
  });
}

type Found = { repo: string; name: string; tree: string };

function treesIn(repo: string): Found[] {
  let names: string[] = [];
  try { names = fs.readdirSync(path.join(repo, WORKTREES_DIR)); } catch { return []; }
  return names.map((name) => ({ repo, name, tree: path.join(repo, WORKTREES_DIR, name) }))
    .filter(({ name, tree }) => !name.startsWith(TRASH_PREFIX) && fs.existsSync(path.join(tree, ".git")));
}

/** Every codecast worktree the sweep would look at first: under ~/work and in each checkout this machine keeps. */
async function worktreesOf(home: string): Promise<Found[]> {
  const found = new Map<string, Found>();
  const roots = [...await enumerateLocalRootsAsync(home)];
  try { roots.push(...fs.readdirSync(path.join(home, "work")).map((n) => path.join(home, "work", n))); } catch { /* none here */ }
  for (const repo of roots) {
    if (fs.existsSync(path.join(repo, ".git"))) for (const t of treesIn(repo)) found.set(fs.realpathSync(t.tree), t);
  }
  return [...found.values()];
}

export async function planArchive(o: { home: string; idleMs: number; live?: () => Promise<Live>; runTreesInUse?: RunTreesInUse; sizes?: boolean }): Promise<{ trees: PlannedTree[]; freed: number | null }> {
  const live = await (o.live ?? readLive)();
  const runs = o.runTreesInUse ?? runTreesInUseVia(async () => liveRunIdsOf(await readLiveRunsOnDevice()));
  const cwds = readProcessCwds().catch(() => null);
  const args = readProcessArgs().catch(() => null);
  /** The tree's own row last, after those of the worktrees inside it, which go first. */
  const plan = async ({ repo, name, tree }: Found): Promise<PlannedTree[]> => {
    const using = await worktreeUse(repo, tree, { ...live, processCwds: () => cwds, processArgs: () => args, log: () => {} }, Date.now()).catch((err) => `could not tell who uses it: ${String(err).slice(0, 80)}`);
    if (using) return [{ path: tree, stays: using }];
    const inRun = await runs(repo).catch(() => null);
    if (!inRun || inRun.has(name)) return [{ path: tree, stays: inRun ? "a live run works in it" : "cannot tell whether a live run works in it" }];
    const inner = (await mapLimit(treesIn(tree), 1, plan)).flat();
    const blocked = inner.find((t) => t.stays);
    if (blocked) return [...inner, { path: tree, stays: `${path.basename(blocked.path)}, a worktree inside it, stays` }];
    const s = await surveyTree(repo, name, tree, { idleMs: o.idleMs, estimate: true });
    if ("stays" in s) return [...inner, { path: tree, stays: s.stays }];
    return [...inner, { path: tree, archive: { files: s.toGit.length + s.toStore.length + s.deleted.length, private: [...s.toStore].sort(), bytes: s.bytes, idleDays: Math.floor((Date.now() - s.lastUsed) / 86_400_000) } }];
  };
  const trees = (await mapLimit(await worktreesOf(o.home), 2, plan)).flat();
  return { trees, freed: o.sizes === false ? null : await freedBy(trees.filter((t) => t.archive).map((t) => t.path)) };
}

/** Bytes a delete of all `trees` gives back: a file hard linked from anywhere else frees nothing. Null where `find -printf` is missing. */
export async function freedBy(all: readonly string[]): Promise<number | null> {
  // One inside another of them is counted with it.
  const trees = all.filter((t) => !all.some((o) => t.startsWith(`${o}/`)));
  let freed = 0;
  let failed = false;
  // Only files with several links are remembered: their other names may be in another of the trees.
  const linked = new Map<string, { seen: number; links: number; blocks: number }>();
  await mapLimit([...trees], 2, (tree) => new Promise<void>((resolve) => {
    const child = spawn("find", [tree, "-xdev", "-printf", "%y %n %i %b\n"], { stdio: ["ignore", "pipe", "ignore"] });
    let rest = "";
    child.stdout!.on("data", (d: Buffer) => {
      const lines = (rest + d.toString("latin1")).split("\n");
      rest = lines.pop()!;
      for (const l of lines) {
        const [type, n, inode, b] = l.split(" ");
        if (type === "d" || n === "1") { freed += Number(b) * 512; continue; }
        const at = linked.get(inode) ?? { seen: 0, links: Number(n), blocks: Number(b) };
        at.seen++;
        linked.set(inode, at);
      }
    });
    child.on("error", () => { failed = true; resolve(); });
    child.on("close", (code) => { if (code) failed = true; resolve(); });
  }));
  if (failed) return null;
  for (const f of linked.values()) if (f.seen >= f.links) freed += f.blocks * 512;
  return freed;
}
