import * as fs from "node:fs";
import * as path from "node:path";
import { ManifestError, readManifestFile } from "./manifest.js";
import { MANIFEST_REL_PATH, resolveManifest } from "./resolver.js";

/**
 * The copy list a repair uses: the one the project names today (its file, or the saved input root's, merged with
 * detection as acquire does), never the list a record saved, so a file the project stopped naming does not come back.
 * Copies nothing, says so and lets the repair go on when the saved input folder is gone, or the file is there but
 * cannot be opened or read: the notice names the file, never its contents. Any other error is thrown.
 */
export function repairCopyList(repoRoot: string, inputRoot: string | undefined, notice: (line: string) => void): string[] {
  if (inputRoot && !fs.existsSync(inputRoot)) {
    notice(`the input folder ${inputRoot} is gone, so this repair copied no setup files`);
    return [];
  }
  const file = path.join(inputRoot ?? repoRoot, MANIFEST_REL_PATH);
  const unreadable = () => {
    notice(`${file} cannot be read, so this repair copied no setup files; fix it and repair again to copy them`);
    return [];
  };
  // The same check the daemon's fallback makes (manifest.ts readManifestFile): a folder at the path, no permission on
  // it or above it, or a file that does not parse is unreadable, never missing.
  if (readManifestFile(file).kind === "unreadable") return unreadable();
  try {
    return resolveManifest(repoRoot, inputRoot).setup.copy;
  } catch (err) {
    if (!(err instanceof ManifestError)) throw err;
    return unreadable();
  }
}
