/**
 * What this host may do with old worktrees: `~/.codecast/host-trees.json`, one file per host, read on every question.
 *
 *   {
 *     "archive": { "on": true, "idle_days": 3 },
 *     "hold": { "host": "why", "paths": ["~/src/app/.codecast/worktrees/x", { "path": "/srv/folder", "reason": "why" }] }
 *   }
 *
 * `hold` is the never-touch list. A path covers the tree or folder it names, everything under it, and every folder it
 * stands in (removing that would remove it too); `host` covers the machine, its logs, run folders and session files
 * included (recordHold.ts), and the program file an update replaces (updateKeep.ts). It wins over every way codecast removes a worktree, a clean one and a forced
 * `cast ws destroy` included: each asks here before it changes anything, and the rename into the trash and the trash's
 * delete ask again (trash.ts).
 *
 * `archive` lets the host disk sweep record and remove old trees that hold leftover work (worktreeArchive.ts). With no
 * file it is off and nothing is held. A file that cannot be read, or holds a key or value this does not know, holds
 * everything: a mistyped list must not read as an empty one.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { codecastPath, homeDir } from "../codecastDir.js";

export const ARCHIVE_IDLE_DAYS = 3;

export type HeldPath = { path: string; reason?: string };
export type TreePolicy = { archive: { on: boolean; idleDays: number }; hold: { host: string | null; paths: HeldPath[] } };

export const treePolicyFile = () => codecastPath("host-trees.json");

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function onlyKeys(what: string, v: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(v)) throw new Error(`${what} is not an object`);
  const odd = Object.keys(v).find((k) => !keys.includes(k));
  if (odd) throw new Error(`${what} has an unknown key "${odd}"`);
  return v;
}

function parsePolicy(text: string): TreePolicy {
  const raw = onlyKeys("the file", JSON.parse(text), ["archive", "hold"]);
  const archive = onlyKeys("archive", raw.archive ?? {}, ["on", "idle_days"]);
  const hold = onlyKeys("hold", raw.hold ?? {}, ["host", "paths"]);
  const idleDays = archive.idle_days ?? ARCHIVE_IDLE_DAYS;
  if (archive.on !== undefined && typeof archive.on !== "boolean") throw new Error("archive.on is not true or false");
  if (typeof idleDays !== "number" || !(idleDays >= 1)) throw new Error("archive.idle_days is not a number of days, 1 or more");
  const host = hold.host ?? false;
  if (typeof host !== "boolean" && typeof host !== "string") throw new Error("hold.host is not true, false or a reason");
  const paths = hold.paths ?? [];
  if (!Array.isArray(paths)) throw new Error("hold.paths is not a list");
  return {
    archive: { on: archive.on === true, idleDays },
    hold: {
      host: host === false ? null : host === true || !host.trim() ? "the whole host" : host,
      paths: paths.map((p): HeldPath => {
        const entry = typeof p === "string" ? { path: p } : onlyKeys("a hold.paths entry", p, ["path", "reason"]);
        if (typeof entry.path !== "string") throw new Error("a hold.paths entry names no path");
        if (entry.reason !== undefined && typeof entry.reason !== "string") throw new Error("a hold.paths reason is not text");
        const full = entry.path.replace(/^~(?=\/|$)/, homeDir());
        if (!path.isAbsolute(full)) throw new Error(`hold.paths entry "${entry.path}" is not an absolute path`);
        return { path: path.resolve(full), ...(entry.reason ? { reason: entry.reason } : {}) };
      }),
    },
  };
}

/** The host's policy, or why it cannot be read (then everything is held). */
export function readTreePolicy(): TreePolicy | { unreadable: string } {
  let text: string;
  try {
    text = fs.readFileSync(treePolicyFile(), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { archive: { on: false, idleDays: ARCHIVE_IDLE_DAYS }, hold: { host: null, paths: [] } };
    return { unreadable: (err as Error).message };
  }
  try {
    return parsePolicy(text);
  } catch (err) {
    return { unreadable: (err as Error).message };
  }
}

const within = (p: string, dir: string) => p === dir || p.startsWith(dir === "/" ? dir : `${dir}/`);

/** `p` as written and with the symlinks of whatever part of it exists resolved. */
function spellings(p: string): string[] {
  const full = path.resolve(p);
  for (let at = full; ; at = path.dirname(at)) {
    try {
      return [...new Set([full, path.join(fs.realpathSync(at), path.relative(at, full))])];
    } catch {
      if (at === path.dirname(at)) return [full];
    }
  }
}

/** `p` with the symlinks of whatever part of it exists resolved, so two ways to write one path compare equal. */
export const realSpelling = (p: string): string => spellings(p).at(-1)!;

const unreadableReason = (why: string) => `this host's never-touch list cannot be read (${treePolicyFile()}: ${why})`;
const hostReason = (why: string) => `on this host's never-touch list: ${why}`;

/** Why the whole host is held, or null: `hold.host`, or a list that cannot be read. */
export function hostHeldReason(): string | null {
  const policy = readTreePolicy();
  if ("unreadable" in policy) return unreadableReason(policy.unreadable);
  return policy.hold.host ? hostReason(policy.hold.host) : null;
}

/**
 * Why nothing may touch `target`, a tree or folder, or null when the never-touch list does not cover it. `ownFiles`: the
 * caller writes only files of `target` itself, so a held tree standing inside it does not count.
 */
export function heldReason(target: string, ownFiles = false): string | null {
  return heldAmong([target], ownFiles);
}

/** heldReason for the first of `targets` the list covers, the list read once; a caller asking about many passes the one it read. */
export function heldAmong(targets: readonly string[], ownFiles = false, policy = readTreePolicy()): string | null {
  if ("unreadable" in policy) return unreadableReason(policy.unreadable);
  if (policy.hold.host) return hostReason(policy.hold.host);
  return heldByPath(policy, targets, ownFiles);
}

/**
 * For a run's own copy (ownCopy.ts), the one exception to a hold on the whole host: why `target` stays all the same, or
 * null when the host is held as a whole and nothing else in the list covers it.
 */
export function heldBesidesHost(target: string): string | null {
  const policy = readTreePolicy();
  if ("unreadable" in policy) return unreadableReason(policy.unreadable);
  return policy.hold.host ? heldByPath(policy, [target], false) : "this host is not held as a whole";
}

/**
 * For work that leaves `target` standing, as a run's reset of its own earlier tree: why the list covers this tree itself,
 * or null. A hold on the whole host alone does not count, since nothing is released or removed.
 */
export function heldItself(target: string): string | null {
  const policy = readTreePolicy();
  return "unreadable" in policy ? unreadableReason(policy.unreadable) : heldByPath(policy, [target], false);
}

function heldByPath(policy: TreePolicy, targets: readonly string[], ownFiles: boolean): string | null {
  if (!policy.hold.paths.length) return null;
  const at = targets.flatMap(spellings);
  const hit = policy.hold.paths.find((h) => spellings(h.path).some((held) => at.some((t) => within(t, held) || (!ownFiles && within(held, t)))));
  return hit ? `on this host's never-touch list${hit.reason ? `: ${hit.reason}` : ""}` : null;
}

/** Is the whole host held, or its list unreadable? A held path alone does not count. */
export function wholeHostHeld(): boolean {
  const policy = readTreePolicy();
  return "unreadable" in policy || !!policy.hold.host;
}

/** Throw when `target` is held, before anything of it changes. */
export function refuseHeld(target: string): void {
  const held = heldReason(target);
  if (held) throw new Error(`${path.basename(target)} is kept: ${held}`);
}
