/** Writing the laptop's files into a host's home, and keeping what they replace. */

import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256 } from "./bundle.js";
import { type CheckoutTracking, matchesGitBlob } from "./checkoutFiles.js";
import { stripOwnedSections, type MirrorKind } from "./transform.js";

function ensureDirChain(root: string, relDir: string): string {
  let dir = root;
  for (const part of relDir.split("/").filter(Boolean)) {
    dir = path.join(dir, part);
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!st) fs.mkdirSync(dir, { mode: 0o700 });
    else if (st.isSymbolicLink()) throw new Error("destination directory is a symlink");
    else if (!st.isDirectory()) throw new Error("destination directory is not a directory");
  }
  return dir;
}

/** Atomic write with receiveFile's rules: no symlinked component, regular-file destination only. */
export function writeMirroredFile(root: string, rel: string, bytes: Buffer, mode: "0600" | "0700"): void {
  const dir = ensureDirChain(root, path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel));
  const dest = path.join(root, rel);
  const old = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (old && !old.isFile()) throw new Error("destination is not a regular file");
  const temp = fs.mkdtempSync(path.join(dir, ".cast-mirror-"));
  try {
    const file = path.join(temp, "file");
    fs.writeFileSync(file, bytes, { mode: mode === "0700" ? 0o700 : 0o600 });
    fs.chmodSync(file, mode === "0700" ? 0o700 : 0o600);
    fs.renameSync(file, dest);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** Whether every value of `before` is still in `after`: keys by name, list items in any order. */
function holds(after: unknown, before: unknown): boolean {
  if (Array.isArray(before)) return Array.isArray(after) && before.every((item) => after.some((other) => isDeepStrictEqual(other, item)));
  if (before === null || typeof before !== "object") return after === before;
  return !!after && typeof after === "object" && !Array.isArray(after)
    && Object.entries(before).every(([key, value]) => Object.hasOwn(after, key) && holds((after as Record<string, unknown>)[key], value));
}

/** Whether every line of `before` is still somewhere in `after`. */
function holdsLines(after: Buffer, before: Buffer): boolean {
  const lines = (bytes: Buffer) => bytes.toString("utf8").split("\n").map((line) => line.trimEnd());
  const have = new Set(lines(after));
  return lines(before).every((line) => !line || have.has(line));
}

/**
 * The part of a host's file that writing `next` over it, or deleting it, would
 * lose: all of it for a file written whole, the file as it was for settings
 * whose merge changes or drops a value, only the MCP servers for
 * ~/.claude.json, which also holds the sign-in. Null when nothing is lost.
 */
function lostTo(kind: MirrorKind, current: Buffer, next: Buffer): Buffer | null {
  if (kind === "gitconfig") return holdsLines(next, current) ? null : current;
  if (kind !== "claude-settings" && kind !== "codex-hooks" && kind !== "codex-toml" && kind !== "claude-mcp") return stripOwnedSections(current.toString("utf8")).trim() ? current : null;
  const read = (bytes: Buffer): unknown => {
    const text = bytes.toString("utf8");
    if (kind === "codex-toml") return Bun.TOML.parse(text);
    const value = JSON.parse(text.trim() || "{}");
    return kind === "claude-mcp" ? { mcpServers: value.mcpServers ?? {}, projects: Object.fromEntries(Object.entries<any>(value.projects ?? {}).filter(([, p]) => p?.mcpServers).map(([root, p]) => [root, { mcpServers: p.mcpServers }])) } : value;
  };
  let before: unknown;
  try { before = read(current); } catch { return kind === "claude-mcp" ? null : current; }
  if (holds(read(next), before)) return null;
  return kind === "claude-mcp" ? Buffer.from(JSON.stringify(before, null, 2) + "\n") : current;
}

/** Where copies go: out of every checkout and agent folder, so git never lists one and no agent loads one. */
const KEPT_ROOT = ".codecast/mirror-kept";

/**
 * Before a push overwrites or deletes a file here: copy what would be lost and
 * return the copy's path. Null when nothing is, or when the file's checkout has
 * this version committed. `takenIn` is a memory the laptop has read back, which
 * loses nothing when all its lines are in `next`. Throws when the copy cannot
 * be written, and then the file must stay as it is.
 */
export async function keepCopy(home: string, rel: string, kind: MirrorKind, current: Buffer, next: Buffer, checkouts: CheckoutTracking, takenIn = false): Promise<string | null> {
  const lost = lostTo(kind, current, next);
  if (!lost || takenIn && holdsLines(next, current)) return null;
  const mode = fs.statSync(path.join(home, rel)).mode;
  const git = await checkouts.of(rel);
  if (git.state === "tracked" && matchesGitBlob(current, mode, git.committed)) return null;
  const copy = `${KEPT_ROOT}/${rel}.${sha256(lost).slice(0, 12)}`;
  writeMirroredFile(home, copy, lost, mode & 0o100 ? "0700" : "0600");
  return copy;
}
