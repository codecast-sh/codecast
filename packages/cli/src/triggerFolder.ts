// The folder a trigger runs in, when it is bound to another of the person's
// machines. Home folders differ between machines (/Users/<name> on a Mac,
// /home/ubuntu on a cloud host), so the folder the command ran in is not one the
// other machine has. A trigger that kept it skipped every firing of its precheck
// (tr-34677: armed on a cloud host for a Mac, ten hours without one run).
import { pathHome, pathUnderRoot } from "@codecast/shared/contracts";

interface FolderDevice {
  device_id: string;
  label?: string | null;
  hostname?: string | null;
  local_project_roots?: string[];
}

/** A worktree cast made exists on one machine only; its repository is what the other one has. */
const outOfWorktree = (folder: string) => folder.replace(/\/\.codecast\/worktrees\/[^/]+/, "");

/**
 * `folder` as the device has it: the same place under that machine's home, else
 * the one project there with the same name. Null when neither names one folder.
 */
export function folderOnDevice(folder: string, reported: string[]): string | null {
  // A machine can report another machine's home as a project (from a synced session).
  // A home, or the folder of homes, holds every path below it, so it names no project.
  const roots = reported.filter((r) => !/^\/(Users|home)(\/[^/]+)?\/*$/.test(r));
  const wanted = outOfWorktree(folder);
  if (roots.some((r) => pathUnderRoot(wanted, r))) return wanted;
  const home = pathHome(wanted);
  if (!home) return null;
  const inHome = wanted.slice(home.length);
  const homes = [...new Set(roots.map(pathHome).filter((h): h is string => !!h))];
  if (!inHome) return homes.length === 1 ? homes[0] : null;
  const same = homes.map((h) => h + inHome).filter((p) => roots.some((r) => pathUnderRoot(p, r)));
  if (same.length) return same.length === 1 ? same[0] : null;
  // Projects sit one folder down from the home's parents: ~/src/<name>, ~/work/<name>.
  const [, , name, ...rest] = inHome.split("/");
  if (!name) return null;
  const named = roots.filter((r) => r.split("/").length === 5 && pathHome(r) && r.endsWith(`/${name}`));
  return named.length === 1 ? [named[0], ...rest].join("/") : null;
}

/**
 * Whether a trigger's runs use its folder: a precheck runs there, and so does a
 * fresh session. A run is fresh when asked for (--spawn), or when no session and
 * no project's main session takes it.
 */
export function runsInFolder(t: { precheck?: unknown; spawn?: unknown; session?: unknown; project?: unknown }): boolean {
  return !!t.precheck || !!t.spawn || !(t.session || t.project);
}

/**
 * The folder to store on a trigger bound to `device`. One that reads its folder
 * (a precheck or a fresh session runs there) is refused when the machine has no
 * match; one that only sends a message keeps the folder it came with.
 */
export function triggerFolderFor(folder: string, device: FolderDevice, readsFolder: boolean): string {
  const there = folderOnDevice(folder, device.local_project_roots ?? []);
  if (there) return there;
  if (!readsFolder) return folder;
  const name = device.label || device.hostname || device.device_id.slice(0, 8);
  console.error(`${name} has no folder matching ${folder}, where this trigger would run. Pass --project-path <a folder on that machine>.`);
  process.exit(1);
}
