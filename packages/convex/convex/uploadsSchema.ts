import { defineTable } from "convex/server";
import { v } from "convex/values";

export const uploadTables = {
  // Public image links keep their owner until image or account deletion.
  // Only the temporary bundle rows below participate in the unclaimed file sweep.
  image_uploads: defineTable({
    user_id: v.id("users"),
    storage_id: v.id("_storage"),
    url: v.string(),
    storage_uuid: v.string(),
  })
    .index("by_uuid", ["storage_uuid"])
    .index("by_url", ["url"])
    .index("by_user", ["user_id"]),

  // Pictures only signed-in people of a workspace may open (closedPictures.ts).
  // Which workspace is read from the session at each request, so no copy of it
  // is kept here. storage_id never leaves the server: lib/storageUrl.ts refuses
  // it, and no answer, error or log carries it.
  closed_pictures: defineTable({
    token: v.string(),
    user_id: v.id("users"),
    conversation_id: v.id("conversations"),
    storage_id: v.id("_storage"),
    media_type: v.string(),
    size: v.number(),
    created_at: v.number(),
    card_ids: v.optional(v.array(v.id("session_decisions"))), // design cards it was put on, whose readers it opens for (lib/decisionShots.ts)
  })
    .index("by_token", ["token"])
    .index("by_storage_id", ["storage_id"])
    .index("by_conversation", ["conversation_id"])
    .index("by_user", ["user_id"]),

  // Bundle files a CLI uploaded ahead of its publish (POST /cli/artifacts/upload),
  // so big files never pass through the publish action's 64 MB heap as base64.
  // A row proves who uploaded the blob; the publish that attaches it deletes the
  // row, and the sweep deletes blobs nobody attached.
  artifact_uploads: defineTable({
    user_id: v.id("users"),
    storage_id: v.id("_storage"),
    created_at: v.number(),
  })
    .index("by_storage_id", ["storage_id"])
    .index("by_created_at", ["created_at"]),
};
