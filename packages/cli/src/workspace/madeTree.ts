/**
 * Proof that one acquire made a worktree's folder itself, taken while it still held the workspace's operation lock
 * (lifecycle.ts). `created` in its answer says only that the workspace had no record before.
 */
import * as fs from "node:fs";

export interface MadeTree {
  /** The folder as the file system knows it, so one made later at the same path is another. */
  id: string;
  /** When its setup was done: whatever was written there later is not the setup's. */
  at: string;
}

export function folderId(tree: string): string {
  const st = fs.lstatSync(tree, { bigint: true });
  if (!st.isDirectory()) throw new Error("its path is not a folder");
  return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}

export const madeTree = (tree: string): MadeTree => ({ id: folderId(tree), at: new Date().toISOString() });
