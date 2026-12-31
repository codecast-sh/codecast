import * as fs from "node:fs";
import { TEMP_FILE_MODE, reuseTempFile, sweptTempDir } from "./tempFiles.js";
import { safeFileName, type AttachedFileRef } from "@codecast/shared/contracts";

export const attachedFilesDir = (): string => sweptTempDir("codecast/files");

/** A file attached in the web composer (shared/contracts/fileAttachment),
 *  saved under its own name in a folder per upload so the agent sees the name
 *  the person picked. Null when the server reports it gone; a failed fetch
 *  throws so delivery re-pends rather than sending the text without it. */
export async function downloadAttachedFile(
  ref: AttachedFileRef,
  storageUrl: (storageId: string) => Promise<string | null>,
  log: (line: string) => void = () => {},
  root: string = attachedFilesDir(),
): Promise<string | null> {
  const dir = `${root}/${ref.storageId}`;
  const destPath = `${dir}/${safeFileName(ref.name)}`;
  if (reuseTempFile(destPath)) return destPath;
  const url = await storageUrl(ref.storageId);
  if (!url) {
    log(`downloadAttachedFile: no URL for storage id ${ref.storageId} (auth rejected or file missing)`);
    return null;
  }
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(destPath, Buffer.from(await resp.arrayBuffer()), { mode: TEMP_FILE_MODE });
  return destPath;
}
