// The one check a write of `projects.icon` goes through (webCreate and
// webUpdate): the string must be an icon the shared contract parses, and an
// uploaded image must be a small raster file the server itself holds. The
// upload goes straight to storage (images.generateUploadUrl hands out a
// generic grant), so the size is what Convex storage measured, and the type is
// the `contentType` label the client sent at upload, not a look at the bytes.
// That label is enough here: an icon is served with that type and drawn only
// as an image, never as markup. Nothing is deleted on a refusal: the id may
// belong to someone else's attachment.
import { normalizeProjectIconInput, parseProjectIcon, projectIconImageProblem } from "@codecast/shared/contracts/projectIcon";

/** The value to store for an icon write: the canonical string, or undefined
 *  to clear the field (a blank). Throws for anything that is not an icon. */
export async function checkedProjectIcon(ctx: { db: any }, raw: string): Promise<string | undefined> {
  const stored = normalizeProjectIconInput(raw);
  if (stored === null) return undefined;
  const icon = parseProjectIcon(stored);
  if (icon?.kind === "image") {
    let object: { size?: number; contentType?: string } | null = null;
    try {
      object = await ctx.db.system.get(icon.storageId);
    } catch {
      object = null;
    }
    const problem = projectIconImageProblem(object);
    if (problem) throw new Error(problem);
  }
  return stored;
}
