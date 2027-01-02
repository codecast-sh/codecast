/**
 * `cast ws archive | archived | unarchive | hold | unhold`: what the host disk sweep would do with old worktrees that
 * hold leftover work, the host's switch for it, the records, the way back, and the never-touch list (treePolicy.ts).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Command } from "commander";
import { homeDir } from "../codecastDir.js";
import { writeFileAtomic } from "../fsAtomic.js";
import { planArchive, type PlannedTree } from "../worktreeArchivePlan.js";
import { keptStore, listKept, restoreArchived } from "../worktreeArchive.js";
import { noteHeldTrees } from "./heldRecord.js";
import { describeRoom, freeRoom, keptRoom } from "./heldRoom.js";
import { keptDir } from "./recordHold.js";
import { KEPT_PREFIX, letGo } from "./trash.js";
import { readTreePolicy, treePolicyFile, type TreePolicy } from "./treePolicy.js";

const gb = (n: number) => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`;

function policyOrExit(): TreePolicy {
  const p = readTreePolicy();
  if (!("unreadable" in p)) return p;
  console.error(`${treePolicyFile()} cannot be read (${p.unreadable}). Until it is fixed by hand, no worktree on this host is touched and none of its records is deleted.`);
  process.exit(1);
}

function save(p: TreePolicy): void {
  fs.mkdirSync(path.dirname(treePolicyFile()), { recursive: true });
  writeFileAtomic(treePolicyFile(), `${JSON.stringify({ archive: { on: p.archive.on, idle_days: p.archive.idleDays }, hold: { host: p.hold.host ?? false, paths: p.hold.paths } }, null, 2)}\n`, { sync: true });
}

function describePolicy(p: TreePolicy): string {
  const holds = p.hold.host ? `the whole host is held (${p.hold.host})` : p.hold.paths.length ? `${p.hold.paths.length} path(s) held` : "nothing held";
  return `archiving is ${p.archive.on ? "on" : "off"} here, for trees unused ${p.archive.idleDays} day(s); ${holds}`;
}

export function printPlan(trees: readonly PlannedTree[], freed: number | null): void {
  const go = trees.filter((t) => t.archive);
  for (const t of go) {
    console.log(`would archive  ${t.path}  (${t.archive!.files} file(s), ${gb(t.archive!.bytes)} to keep, unused ${t.archive!.idleDays} days)`);
    for (const p of t.archive!.private) console.log(`    outside git  ${p}`);
  }
  for (const t of trees) if (!t.archive) console.log(`stays          ${t.path}  (${t.stays})`);
  const keep = go.reduce((n, t) => n + t.archive!.bytes, 0);
  console.log(`\n${go.length} of ${trees.length} worktrees would be archived, keeping ${gb(keep)} of leftovers${freed === null ? "" : ` and freeing ${gb(freed)} (space shared by hard links with what stays is not counted)`}. Nothing was changed.`);
}

export function registerArchiveCommands(ws: Command, repoRootHere: () => string): void {
  ws.command("archive")
    .description("Show which old worktrees on this host the disk sweep would record and remove, changing nothing. --on lets the sweep do it here, --off stops it")
    .option("--on", "Let this host's disk sweep archive old worktrees (off until then)")
    .option("--off", "Stop it")
    .option("--idle-days <n>", "Days a tree must have been unused")
    .option("--json", "Print the plan as JSON")
    .action(async (o: { on?: boolean; off?: boolean; idleDays?: string; json?: boolean }) => {
      const policy = policyOrExit();
      const idleDays = o.idleDays === undefined ? policy.archive.idleDays : Number(o.idleDays);
      if (!(idleDays >= 1)) { console.error("--idle-days takes a number of days, 1 or more"); process.exit(1); }
      if (o.on || o.off) {
        save({ ...policy, archive: { on: !!o.on && !o.off, idleDays } });
        console.log(describePolicy(policyOrExit()));
        return;
      }
      const { trees, freed } = await planArchive({ home: homeDir(), idleMs: idleDays * 86_400_000 }).catch((err: Error) => {
        console.error(`cannot plan: ${err.message}`);
        process.exit(1);
      });
      if (o.json) console.log(JSON.stringify({ trees, freed }, null, 2));
      else { printPlan(trees, freed); console.log(describePolicy(policy)); }
    });

  ws.command("archived")
    .description("List this repository's archived worktrees, newest first")
    .action(async () => {
      const all = await listKept(repoRootHere());
      if (!all.length) console.log("(no archived worktrees)");
      for (const k of all) console.log(k.missing ? `${k.manifest.id}  its files outside git cannot be read (${k.missing}); the rest is at ${k.ref}` : `${k.manifest.id}  ${k.manifest.name}  ${k.manifest.path}  (${k.manifest.reason}; ${k.manifest.store.length} file(s) in ${keptStore(k.manifest.id)})`);
    });

  ws.command("unarchive <name>")
    .description("Bring an archived worktree back where it stood: its branch, what was staged, and every file it held. Takes a name (the newest record) or an id from cast ws archived")
    .option("--to <dir>", "Put it somewhere else")
    .action(async (name: string, o: { to?: string }) => {
      const back = await restoreArchived(repoRootHere(), name, o.to).catch((err: Error) => {
        console.error(`unarchive failed: ${err.message}`);
        process.exit(1);
      });
      console.log(back.path);
      for (const n of back.notes) console.log(n);
    });

  ws.command("hold [paths...]")
    .description("Never let codecast remove these worktrees, or anything under these folders, on this host, clean or not. With no path, print the list")
    .option("--host", "Hold every worktree on this host, and keep its logs, cast run folders, session files, browser folders and pictures")
    .option("--reason <text>", "Why, shown wherever a tree is kept for it")
    .action(async (paths: string[], o: { host?: boolean; reason?: string }) => {
      const p = policyOrExit();
      if (o.host) p.hold.host = o.reason ?? "the whole host";
      for (const given of paths) {
        const at = path.resolve(given);
        p.hold.paths = [...p.hold.paths.filter((h) => h.path !== at), { path: at, ...(o.reason ? { reason: o.reason } : {}) }];
        if (!fs.existsSync(at)) console.log(`note: nothing is at ${at} now`);
      }
      if (o.host || paths.length) save(p);
      try { noteHeldTrees(); } catch { /* the daemon notes them within a minute */ }
      if (p.hold.host) console.log(`the whole host: ${p.hold.host}`);
      for (const h of p.hold.paths) console.log(`${h.path}${h.reason ? `  (${h.reason})` : ""}`);
      if (!p.hold.host && !p.hold.paths.length) console.log("(nothing held)");
      if (p.hold.host) console.log(describeRoom(await keptRoom(), freeRoom()));
    });

  ws.command("unhold [paths...]")
    .description("Take paths, or with --host the whole host, off the never-touch list. Given kept trash (_trash-kept-…), let the sweeps delete it")
    .option("--host", "Lift the hold on the whole host; held paths stay held")
    .action((paths: string[], o: { host?: boolean }) => {
      const p = policyOrExit();
      const kept = paths.map((x) => path.resolve(x)).filter((x) => path.basename(x).startsWith(KEPT_PREFIX) && fs.existsSync(x) && !p.hold.paths.some((h) => h.path === x));
      for (const x of kept) console.log(`${x} is no longer kept: a later sweep deletes it (now ${letGo(x)})`);
      const gone = new Set(paths.map((x) => path.resolve(x)).filter((x) => !kept.includes(x)));
      if (kept.length && !gone.size && !o.host) return;
      const unknown = [...gone].filter((g) => !p.hold.paths.some((h) => h.path === g));
      if (unknown.length || (!o.host && !gone.size)) {
        console.error(unknown.length ? `not on the list: ${unknown.join(", ")}` : "name a path, or --host");
        process.exit(1);
      }
      save({ ...p, hold: { host: o.host ? null : p.hold.host, paths: p.hold.paths.filter((h) => !gone.has(h.path)) } });
      console.log(describePolicy(policyOrExit()));
      if (o.host && fs.existsSync(keptDir())) console.log(`what was set aside meanwhile stays in ${keptDir()}, and nothing deletes it later`);
    });
}
