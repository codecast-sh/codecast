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

/**
 * The part of a host's file that writing `next` over it would lose: all of it
 * for a file written whole, the file as it was for settings whose merge
 * changes or drops a value, only the MCP servers for ~/.claude.json, which also
 * holds the sign-in. Null when nothing is lost.
 */
export function lostTo(kind: MirrorKind, current: Buffer, next: Buffer): Buffer | null {
  if (kind === "gitconfig") return null; // only the mirror's own block is written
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

/**
 * Before the laptop's first version of a file replaces the host's own: copy
 * what would be lost to `<name>.host-<hash>` beside it and return that path.
 * Null when nothing is, or when the file's checkout has it committed. The name
 * keeps an agent from loading the copy (a skill, a command or a memory ends in
 * .md), and the same version is copied once.
 */
export async function keepHostVersion(home: string, rel: string, kind: MirrorKind, current: Buffer, next: Buffer, checkouts: CheckoutTracking): Promise<string | null> {
  const lost = lostTo(kind, current, next);
  if (!lost) return null;
  const mode = fs.statSync(path.join(home, rel)).mode;
  const git = await checkouts.of(rel);
  if (git.state === "tracked" && matchesGitBlob(current, mode, git.committed)) return null;
  const copy = `${rel}.host-${sha256(lost).slice(0, 12)}`;
  writeMirroredFile(home, copy, lost, mode & 0o100 ? "0700" : "0600");
  return copy;
}

/**
 * Before a file the laptop no longer sends is deleted, or loses what the
 * laptop's version put in it: copy it to ~/.codecast/mirror-kept, out of any
 * checkout, and return that path. Null when nothing is lost.
 */
export function keepDeleted(home: string, rel: string, kind: MirrorKind, current: Buffer, next: Buffer, mode: "0600" | "0700"): string | null {
  const lost = lostTo(kind, current, next);
  if (!lost) return null;
  const copy = `.codecast/mirror-kept/${rel}.${sha256(lost).slice(0, 12)}`;
  writeMirroredFile(home, copy, lost, mode);
  return copy;
}

/** Why a file named like a key (isKeyFileName) is left out of a push. */
export const KEY_FILE_REASON = "named like a key, so it stays on this machine";
