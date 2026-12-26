// The credential and setup files of a move: which go beside a checkout, and
// which stay on each machine only for their name (credentialRule.ts).

import * as fs from "node:fs";
import * as path from "node:path";
import { collectCopyFiles, InvalidWorkspaceManifest, manifestCopyEntries } from "../workspace/copyFiles.js";
import { credentialRule } from "./credentialRule.js";
import { gitSafe, movesAsRepo, type RemoteHost } from "./session-move.js";

/** The setup files a move copies beside a checkout, relative to `root`; none when the project's own list cannot be used. */
export function setupFiles(root: string, warn: (msg: string) => void): string[] {
  let candidates: string[] = [];
  try {
    candidates = manifestCopyEntries(root);
  } catch (err) {
    // A manifest that exists and does not parse is a declaration this transfer
    // must not guess around. A resolver that could not run at all (no git, no
    // detectable project) is the ordinary case the fallback list is for.
    if (err instanceof InvalidWorkspaceManifest) {
      warn(`setup-file copy skipped: ${err.message}`);
      return [];
    }
  }
  if (candidates.length === 0) {
    candidates = [".env", ".env.local", ".env.development", ".env.production"];
  }

  let files: string[];
  try {
    files = collectCopyFiles(root, candidates);
  } catch (err) {
    warn(`setup-file copy refused: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
  return files;
}

/** The credential files bringing `p` leaves on this machine only for their name, as absolute paths. */
export async function credentialsLeftInPath(p: string): Promise<string[]> {
  const real = fs.realpathSync(p);
  const rule = credentialRule(real);
  if (movesAsRepo(p)) {
    const copied = setupFiles(real, () => {});
    return gitSafe(real, ["ls-files", "-z", "--others", "--exclude-standard"]).out.split("\0").filter((f) => f && rule.leave(f) && !copied.includes(f)).map((f) => path.join(real, f));
  }
  const { runSide } = await import("../cloud/syncSide.js");
  return (await runSide<string[]>({ op: "credentials", cwd: real, scope: { copyList: [...rule.except] }, paths: ["."] })).map((f) => path.join(real, f));
}

/** Where the untracked credential files of a folder on the host would land here. They stay there, named, and what this folder has in their place stays too. */
export async function folderLeftOnHost(host: RemoteHost, remoteDir: string, localDir: string): Promise<string[]> {
  const { runRemoteSide } = await import("../cloud/syncSide.js");
  const left = await runRemoteSide<string[]>(host, { op: "credentials", cwd: remoteDir, scope: { copyList: [...credentialRule(localDir).except] }, paths: ["."] });
  reportLeftOnHost(remoteDir, left);
  const real = fs.existsSync(localDir) ? fs.realpathSync(localDir) : localDir;
  return left.map((rel) => path.join(real, rel));
}

export function reportLeftOnHost(remoteDir: string, left: string[] = []): void {
  if (left.length) console.error(`  left on the host: ${left.map((rel) => path.posix.join(remoteDir, rel)).join(", ")}`);
}
