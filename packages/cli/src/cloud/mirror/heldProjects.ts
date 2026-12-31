/**
 * A registered project whose folder is gone from the person's machine: deleted,
 * or on a disk that is not mounted and back tomorrow. The machine has nothing
 * to send for it, and the host's copy is not the machine's to delete.
 *
 * The bundle names its target as held, and says which project brought in each
 * file outside its own root (its parent's instructions, a script it names).
 * The receiver carries the stamp entries of a held project forward untouched:
 * nothing is pruned, and nothing is forgotten, so an edit made while the folder
 * was away lands when it is back and a host edit is still seen as one.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { INSTRUCTION_FILE_RE, AGENT_CONTEXT_ROOTS, GONE_PROJECT_REASON, SHELL_ENV_FILES, SKILL_STATE_FILES } from "./discovery.js";
import type { MirrorStamp, StampFile } from "./apply.js";
import type { BundleHeader } from "./bundle.js";
import type { TouchLedger } from "./ledger.js";
import type { ProjectRegistration } from "./projectRefresh.js";

const under = (rel: string, root: string) => rel === root || rel.startsWith(`${root}/`);

// ---------------------------------------------------------------------------
// The machine the folder is gone from
// ---------------------------------------------------------------------------

/** Whether a project's folder is gone: missing, or no longer a folder. Any other failure to look (a permission) throws. */
export async function isFolderGone(root: string): Promise<boolean> {
  try { return !(await fs.promises.stat(root)).isDirectory(); }
  catch (err) {
    if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return true;
    throw err;
  }
}

/** The registered source folders that are gone. The folder a launch is for must be there: without it this throws. */
export async function goneSourceRoots(projects: readonly ProjectRegistration[], launchRoot: string | undefined, ledger: TouchLedger): Promise<string[]> {
  if (launchRoot) {
    ledger.note(launchRoot);
    if (await isFolderGone(launchRoot)) throw new Error(`the folder this launch is for is gone: ${launchRoot}`);
  }
  const gone: string[] = [];
  for (const root of new Set(projects.map((p) => p.sourceRoot))) {
    ledger.note(root);
    if (await isFolderGone(root)) gone.push(root);
  }
  return gone.sort();
}

/**
 * What each listener was told is gone. A launch builds several times and the
 * standing mirror for days, so each says it once, and again if the folder
 * comes back and goes.
 */
const toldGone = new WeakMap<(m: string) => void, Set<string>>();
export function noteGone(say: (m: string) => void, host: string, gone: readonly string[]): void {
  const told = toldGone.get(say) ?? new Set<string>();
  toldGone.set(say, told);
  for (const id of told) if (id.startsWith(`${host}|`) && !gone.includes(id.slice(host.length + 1))) told.delete(id);
  for (const root of gone) {
    if (told.has(`${host}|${root}`)) continue;
    told.add(`${host}|${root}`);
    say(`skipped ${root}: ${GONE_PROJECT_REASON}`);
  }
}

// ---------------------------------------------------------------------------
// The host that holds the copy
// ---------------------------------------------------------------------------

/** The previous stamp with its holds lifted: this bundle says again what is held. */
export function liftHolds(stamp: MirrorStamp | null | undefined): MirrorStamp | null {
  if (!stamp) return null;
  return { ...stamp, files: Object.fromEntries(Object.entries(stamp.files).map(([rel, { held: _, ...info }]) => [rel, info])) };
}

/** A file the home walk sends whoever else names it (collectMirrorSources), so one it stops sending was deleted there. ~/.local/bin is not one: only its portable scripts are sent. */
function isHomeSource(rel: string): boolean {
  return [...AGENT_CONTEXT_ROOTS, ".gitconfig", ".claude.json", ".mcp.json", ...SHELL_ENV_FILES, ...SKILL_STATE_FILES].some((root) => under(rel, root)) || INSTRUCTION_FILE_RE.test(rel);
}

export interface HeldProjects {
  /** The held targets that are on this host. One deleted here has nothing left to hold. */
  roots: string[];
  /** The entry to carry forward for a file the bundle no longer names, or null when no held project has it. */
  carry(rel: string, info: StampFile): StampFile | null;
  /** Who names each file from outside its own root, for the next stamp. */
  namedBy: Record<string, string[]>;
}

/** `prev` is the stamp as it was written, holds included. */
export function heldProjects(home: string, header: BundleHeader, prev: MirrorStamp | null | undefined): HeldProjects {
  const roots = (header.held_projects ?? []).filter((root) => fs.existsSync(path.join(home, root)));
  const namedBy: Record<string, string[]> = { ...header.named_by };
  if (!roots.length) return { roots, namedBy, carry: () => null };
  // A held project's own names are not in this bundle, so they come from the last stamp.
  for (const [rel, names] of Object.entries(prev?.named_by ?? {})) {
    const held = names.filter((root) => roots.includes(root));
    if (held.length) namedBy[rel] = [...new Set([...(namedBy[rel] ?? []), ...held])];
  }
  // A file outside the root is held from the push that finds the folder gone.
  // One still sent after that, for the home or another project, belongs to
  // that sender: when it stops arriving, the host drops it.
  const newlyHeld = roots.filter((root) => prev?.project_roots?.includes(root));
  const holdsOutside = (rel: string) => !isHomeSource(rel)
    && !!namedBy[rel]?.some((root) => prev?.files[rel]?.held ? roots.includes(root) : newlyHeld.includes(root));
  const deepestFirst = [...roots, ...(header.project_roots ?? [])].sort((a, b) => b.length - a.length);
  return {
    roots, namedBy,
    carry(rel, info) {
      const project = deepestFirst.find((root) => under(rel, root));
      if (project !== undefined && roots.includes(project) || holdsOutside(rel)) return { ...info, held: true };
      // A stamp from before it said who named a file: any file no other owner explains may be the held project's.
      if (prev && !prev.named_by && project === undefined && !isHomeSource(rel)) {
        namedBy[rel] = [...roots];
        return { ...info, held: true };
      }
      return null;
    },
  };
}
