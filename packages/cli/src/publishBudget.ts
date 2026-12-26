// What a publish sends inside its request and what goes up first as raw uploads.
import * as path from "node:path";
import type { PublishPayload } from "./publish.js";

/** File bytes the publish body carries inline. The server decodes them inside a
 * 64 MB heap, so past this the biggest files go up first as raw uploads. */
export const INLINE_BUDGET_BYTES = 4 * 1024 * 1024;

/** Paths to upload ahead of the publish, biggest first, until the inline rest fits the budget. The entry page always stays inline. */
export function pathsToUpload(files: Array<{ path: string; size: number }>, entryPath: string | null, budget = INLINE_BUDGET_BYTES): string[] {
  let inline = files.reduce((sum, f) => sum + f.size, 0);
  const out: string[] = [];
  for (const f of [...files].sort((a, b) => b.size - a.size)) {
    if (inline <= budget) break;
    if (f.path === entryPath) continue;
    out.push(f.path);
    inline -= f.size;
  }
  return out;
}

/** The bundle path of a folder's entry page; null for a single page. */
export function entryPath(payload: PublishPayload): string | null {
  if (payload.kind !== "bundle" || !payload.entryHtmlPath) return null;
  return path.relative(payload.source_path, payload.entryHtmlPath).split(path.sep).join("/");
}
