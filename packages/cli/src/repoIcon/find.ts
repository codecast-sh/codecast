// Where a repo keeps the image it uses as its icon, and the small PNG that
// comes out of it. Only the paths below are read, only inside the checkout, and
// never through a symlink: a link in a repo can point at any file of the
// machine, so a path that is, or runs through, a symlink is skipped, as is
// anything that resolves outside the root. Raster only (SVG can carry script):
// the first candidate that decodes wins, an unreadable one falls through to the next.
//
// Order, best identity first:
//   1. `icon` in package.json (a path inside the checkout)
//   2. app/icon.png|jpg|jpeg|ico (the Next.js convention)
//   3. an AppIcon.appiconset (largest png): Assets.xcassets or Images.xcassets, up to three folders down
//   4. an Android ic_launcher.png (the densest mipmap)
//   5. logo.png at the root, in assets/, docs/ or .github/
//   6. favicon.png|ico at the root, then in public/

import * as fs from "node:fs";
import * as path from "node:path";
import { MAX_ICON_SOURCE_BYTES, iconPngFor } from "./raster.js";

const MAX_PACKAGE_JSON_BYTES = 256 * 1024;
const SKIPPED_DIRS = new Set(["node_modules", ".git", "Pods", "build", "dist", "DerivedData", "vendor", ".next", ".gradle", "target"]);
const MAX_SCANNED_DIRS = 200;
const DENSITIES = ["xxxhdpi", "xxhdpi", "xhdpi", "hdpi", "mdpi"];

/** A relative path inside the checkout, or null when it is absolute, climbs out, or is empty. */
function cleanRel(rel: string): string | null {
  if (!rel || rel.includes("\0") || path.isAbsolute(rel) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(rel)) return null;
  const clean = path.posix.normalize(rel.replace(/\\/g, "/"));
  return clean === "." || clean.startsWith("../") || clean === ".." ? null : clean;
}

/** Whether an open handle is the regular file at `at`, reached through no link: the path still resolves to itself and
 *  names the very inode the handle holds. Opening follows a link in a middle folder, which neither check alone
 *  catches once the link is put back, or left in place. */
export async function openedFileIsAt(handle: fs.promises.FileHandle, at: string): Promise<boolean> {
  try {
    if ((await fs.promises.realpath(at)) !== at) return false;
    const opened = await handle.stat();
    const named = await fs.promises.lstat(at);
    return opened.isFile() && named.isFile() && opened.dev === named.dev && opened.ino === named.ino;
  } catch {
    return false;
  }
}

/** The bytes of a regular file under `root`, or null: not there, over the cap, a symlink anywhere on the way, or outside the root. */
export async function readInside(root: string, rel: string, maxBytes = MAX_ICON_SOURCE_BYTES): Promise<Uint8Array | null> {
  const clean = cleanRel(rel);
  if (!clean) return null;
  try {
    const realRoot = await fs.promises.realpath(root);
    let at = realRoot;
    for (const part of clean.split("/")) {
      at = path.join(at, part);
      if ((await fs.promises.lstat(at)).isSymbolicLink()) return null;
    }
    const real = await fs.promises.realpath(at);
    if (real !== at || !real.startsWith(realRoot + path.sep)) return null;
    // Only a regular file is opened: opening a FIFO for reading blocks until a writer shows up, and a checkout is
    // not trusted not to hold one. O_NONBLOCK covers a file swapped for a FIFO after this check.
    if (!(await fs.promises.lstat(real)).isFile()) return null;
    // O_NOFOLLOW stops a link as the last component only: a folder swapped for a link after the checks
    // above is followed by open, so the handle is checked against the path once it is open.
    const handle = await fs.promises.open(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (!(await openedFileIsAt(handle, real))) return null;
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return null;
      return new Uint8Array(await handle.readFile());
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** The real, non-link entries of a directory under `root`, or [] when it is not one. */
async function listInside(root: string, rel: string): Promise<fs.Dirent[]> {
  const clean = rel === "" ? "" : cleanRel(rel);
  if (clean === null) return [];
  try {
    const realRoot = await fs.promises.realpath(root);
    let at = realRoot;
    for (const part of clean.split("/").filter(Boolean)) {
      at = path.join(at, part);
      if ((await fs.promises.lstat(at)).isSymbolicLink()) return [];
    }
    if ((await fs.promises.realpath(at)) !== at) return [];
    return (await fs.promises.readdir(at, { withFileTypes: true })).filter((e) => !e.isSymbolicLink());
  } catch {
    return [];
  }
}

async function packageIcon(root: string): Promise<string[]> {
  const bytes = await readInside(root, "package.json", MAX_PACKAGE_JSON_BYTES);
  if (!bytes) return [];
  try {
    const icon = (JSON.parse(new TextDecoder().decode(bytes)) as { icon?: unknown }).icon;
    return typeof icon === "string" && cleanRel(icon) ? [cleanRel(icon)!] : [];
  } catch {
    return [];
  }
}

/** AppIcon.appiconset folders up to three levels down, the PNGs of each biggest first. */
async function appIconSets(root: string): Promise<string[]> {
  const sets: string[] = [];
  let scanned = 0;
  let level: string[] = [""];
  for (let depth = 0; depth <= 3 && level.length > 0; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      if (++scanned > MAX_SCANNED_DIRS) return sets;
      for (const entry of await listInside(root, dir)) {
        if (!entry.isDirectory()) continue;
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.name === "AppIcon.appiconset") sets.push(rel);
        else if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith(".")) next.push(rel);
      }
    }
    level = next;
  }
  return sets;
}

async function appIconPngs(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const set of await appIconSets(root)) {
    const sized: { rel: string; size: number }[] = [];
    for (const entry of await listInside(root, set)) {
      if (!entry.isFile() || !/\.png$/i.test(entry.name)) continue;
      const rel = `${set}/${entry.name}`;
      const size = (await fs.promises.stat(path.join(root, rel)).catch(() => null))?.size ?? 0;
      if (size > 0 && size <= MAX_ICON_SOURCE_BYTES) sized.push({ rel, size });
    }
    out.push(...sized.sort((a, b) => b.size - a.size).map((s) => s.rel));
  }
  return out;
}

async function launcherPngs(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const res of ["android/app/src/main/res", "app/src/main/res", "res"]) {
    const dirs = (await listInside(root, res)).filter((e) => e.isDirectory() && /^mipmap-/.test(e.name));
    const rank = (name: string): number => { const i = DENSITIES.findIndex((d) => name.includes(d)); return i < 0 ? DENSITIES.length : i; };
    for (const dir of dirs.sort((a, b) => rank(a.name) - rank(b.name))) out.push(`${res}/${dir.name}/ic_launcher.png`);
  }
  return out;
}

/** The candidate paths for a checkout, best first. Computed lazily, so a repo with a package icon never lists a folder. */
async function* candidates(root: string): AsyncGenerator<string> {
  yield* await packageIcon(root);
  for (const ext of ["png", "jpg", "jpeg", "ico"]) yield `app/icon.${ext}`;
  yield* await appIconPngs(root);
  yield* await launcherPngs(root);
  for (const dir of ["", "assets/", "docs/", ".github/"]) yield `${dir}logo.png`;
  for (const rel of ["favicon.png", "favicon.ico", "public/favicon.png", "public/favicon.ico"]) yield rel;
}

export interface RepoIconFound {
  png: Uint8Array;
  /** Which candidate won, relative to the checkout (for tests and logs). */
  source: string;
}

/** The icon a checkout holds as the small PNG to send, or null when no candidate is a readable raster image. */
export async function findRepoIcon(root: string): Promise<RepoIconFound | null> {
  for await (const rel of candidates(root)) {
    const bytes = await readInside(root, rel);
    const png = bytes && iconPngFor(bytes);
    if (png) return { png, source: rel };
  }
  return null;
}
