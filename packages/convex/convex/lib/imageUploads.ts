import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

// A missing blob leaves only the ownership row to remove. Other storage
// failures must abort the mutation so the uploader can retry.
export async function deleteImageUpload(ctx: MutationCtx, image: Doc<"image_uploads">): Promise<void> {
  if (await ctx.db.system.get(image.storage_id)) await ctx.storage.delete(image.storage_id);
  await ctx.db.delete(image._id);
}
