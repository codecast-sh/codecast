import { MAX_IMAGE_SIZE, UPLOADABLE_IMAGE_TYPES } from "@codecast/shared/files";
import { internal } from "./_generated/api";
import { httpAction, internalAction, internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { mutation, query } from "./functions";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { verifyApiToken } from "./apiTokens";
import { Id } from "./_generated/dataModel";
import { checkConversationAccess } from "./privacy";

async function getAuthenticatedUserId(
  ctx: { db: any },
  apiToken?: string
): Promise<Id<"users"> | null> {
  const sessionUserId = await getAuthUserId(ctx as any);
  if (sessionUserId) {
    return sessionUserId;
  }
  if (apiToken) {
    const result = await verifyApiToken(ctx, apiToken);
    if (result) {
      return result.userId;
    }
  }
  return null;
}

export const generateUploadUrl = mutation({
  args: {
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) {
      throw new Error("Authentication required");
    }
    return await ctx.storage.generateUploadUrl();
  },
});

// Auth (cookie or api_token) is required: an unauthenticated caller gets null.
// A storage id is an unguessable, random handle that only ever reaches a client
// through a conversation/message it already had access to, so requiring auth
// stops an anonymous internet client from resolving signed URLs by id while
// legitimate viewers keep working. The api_token arg exists for the daemon —
// its convex client carries no cookie session, so its downloadImage otherwise
// resolved null and web-sent images were silently dropped from tmux injection.
export const getImageUrl = query({
  args: {
    storageId: v.id("_storage"),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    return await ctx.storage.getUrl(args.storageId);
  },
});

// Guest verification scan cap: how many of a conversation's messages we're
// willing to read to prove requested storage ids belong to it. Images past
// this depth in a single conversation stay unresolved for guests.
const GUEST_IMAGE_SCAN_CAP = 5000;

export const getImageUrls = query({
  args: {
    storageIds: v.array(v.id("_storage")),
    api_token: v.optional(v.string()),
    // Share-scope fallback for unauthenticated viewers: a guest on a public
    // share link names the conversation the ids came from AND presents its
    // share token (id knowledge alone is not a grant). Ignored for
    // authenticated callers.
    conversation_id: v.optional(v.id("conversations")),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (userId) {
      const urls: Record<string, string | null> = {};
      for (const id of args.storageIds) {
        urls[id] = await ctx.storage.getUrl(id);
      }
      return urls;
    }
    // Unauthenticated without a share scope: null (not {}) so the client can
    // tell "not signed in yet" from "these storage objects don't exist" — an
    // empty object would make it cache every requested id as missing and
    // silently hide the images all session.
    if (!args.conversation_id) return null;
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) return null;
    if ((await checkConversationAccess(ctx, null, conversation, args.share_token)) === "denied") return null;
    // Resolve only ids that verifiably belong to the shared conversation —
    // membership is proven by scanning its messages' storage-backed
    // attachments: inline images, and the files an agent sent the reader.
    // Early exit once every requested id is found; typical transcripts have
    // few attachment rows.
    const wanted = new Set<string>(args.storageIds.map((id) => id.toString()));
    const verified = new Set<string>();
    let scanned = 0;
    for await (const msg of ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) =>
        q.eq("conversation_id", args.conversation_id!)
      )) {
      if (++scanned > GUEST_IMAGE_SCAN_CAP) break;
      for (const attachment of [...(msg.images ?? []), ...(msg.files ?? [])]) {
        if (attachment.storage_id && wanted.has(attachment.storage_id.toString())) {
          verified.add(attachment.storage_id.toString());
        }
      }
      if (verified.size === wanted.size) break;
    }
    // Unverified ids resolve to null — a definitive "not part of this share"
    // verdict (cached in memory, never persisted), not a transient miss.
    const urls: Record<string, string | null> = {};
    for (const id of args.storageIds) {
      urls[id] = verified.has(id.toString()) ? await ctx.storage.getUrl(id) : null;
    }
    return urls;
  },
});

// Only the server that stored the bytes can attest to their uploader. The
// generic upload URL and URL lookup above never grant deletion rights.
export const upload = httpAction(async (ctx, request) => {
  const api_token = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const who = api_token && await ctx.runQuery(internal.artifacts.verify, { api_token });
  if (!who) return Response.json({ error: "Authentication required" }, { status: 401 });
  const tooLarge = () => Response.json({ error: "Image exceeds 5 MB" }, { status: 413 });
  if (Number(request.headers.get("content-length")) > MAX_IMAGE_SIZE) return tooLarge();
  const body = await request.blob();
  if (body.size > MAX_IMAGE_SIZE) return tooLarge();
  if (!UPLOADABLE_IMAGE_TYPES.has(body.type)) {
    return Response.json({ error: "Expected a raster image" }, { status: 415 });
  }
  const storageId = await ctx.storage.store(body);
  try {
    const url = await ctx.runMutation(internal.images.recordUpload, { user_id: who.user_id, storage_id: storageId });
    return Response.json({ storageId, url });
  } catch (error) {
    await ctx.storage.delete(storageId);
    throw error;
  }
});

export const recordUpload = internalMutation({
  args: { user_id: v.id("users"), storage_id: v.id("_storage") },
  handler: async (ctx, args): Promise<string> => {
    const url = await ctx.storage.getUrl(args.storage_id);
    if (!url) throw new Error("Could not resolve image URL");
    await ctx.db.insert("image_uploads", { ...args, url });
    return url;
  },
});

const imageArgs = { api_token: v.string(), url: v.string() };

async function ownedUpload(ctx: QueryCtx, { api_token, url }: { api_token: string; url: string }) {
  const who = await verifyApiToken(ctx, api_token);
  if (!who) throw new Error("Authentication required");
  const row = await ctx.db.query("image_uploads").withIndex("by_url", q => q.eq("url", url)).unique();
  return row?.user_id === who.userId ? row : null;
}

export const owned = internalQuery({
  args: imageArgs,
  handler: async (ctx, args) => {
    const row = await ownedUpload(ctx, args);
    return row !== null && (await ctx.db.system.get(row.storage_id)) !== null;
  },
});

export const remove = internalMutation({
  args: imageArgs,
  handler: async (ctx, args) => {
    const row = await ownedUpload(ctx, args);
    if (!row) throw new Error("Only the recorded uploader can delete this image");
    await ctx.storage.delete(row.storage_id);
    await ctx.db.delete(row._id);
    return { storageId: row.storage_id };
  },
});

async function pageStorageId(ctx: QueryCtx, slug: string) {
  const page = await ctx.db.query("artifacts").withIndex("by_slug", q => q.eq("slug", slug)).unique();
  if (!page) throw new Error("Page not found");
  return page.storage_id;
}

export const pageHtml = internalQuery({
  args: { slug: v.string() },
  handler: (ctx, { slug }): Promise<Id<"_storage">> => pageStorageId(ctx, slug),
});

type Counts = { matched: number; unmatched: number; deleted: number };
const legacyArgs = { slug: v.string(), storageIds: v.array(v.id("_storage")), dryRun: v.optional(v.boolean()) };

function checkLimit(ids: string[]) {
  if (ids.length > 100) throw new Error("At most 100 storage IDs per run");
}

// Operator only. Read the stored entry HTML even if the public page expired.
export const removeLegacy = internalAction({
  args: legacyArgs,
  handler: async (ctx, { slug, storageIds, dryRun = true }): Promise<Counts> => {
    checkLimit(storageIds);
    const htmlId: Id<"_storage"> = await ctx.runQuery(internal.images.pageHtml, { slug });
    const html = await ctx.storage.get(htmlId);
    if (!html) throw new Error("Page HTML missing");
    // Compare whole storage URLs. A prefix of a different address is
    // insufficient, and the public URL token can differ from the database ID.
    const urls = new Set((await html.text()).match(/https?:\/\/[^\s/"'<>]+\/api\/storage\/[^\s"'<>?#)]+/g) ?? []);
    const ids = [...new Set(storageIds)];
    const pageUrls: string[] = [];
    for (const id of ids) {
      const url = await ctx.storage.getUrl(id);
      if (url && urls.has(url)) pageUrls.push(url);
    }
    return ctx.runMutation(internal.images.removeReferenced, {
      slug, htmlId, storageIds: ids, pageUrls, dryRun,
    });
  },
});

export const removeReferenced = internalMutation({
  args: { ...legacyArgs, htmlId: v.id("_storage"), pageUrls: v.array(v.string()) },
  handler: async (ctx, { slug, htmlId, storageIds, pageUrls, dryRun = true }): Promise<Counts> => {
    checkLimit(storageIds);
    if (await pageStorageId(ctx, slug) !== htmlId) throw new Error("Page changed during cleanup");
    const urls = new Set(pageUrls);
    const ids = new Set(storageIds);
    let matched = 0;
    for (const id of ids) {
      const url = await ctx.storage.getUrl(id);
      if (!url || !urls.has(url)) continue;
      const file = await ctx.db.system.get(id);
      if (!file?.contentType?.startsWith("image/")) continue;
      const owned = await ctx.db.query("image_uploads").withIndex("by_storage_id", q => q.eq("storage_id", id)).first();
      if (owned) continue;
      matched++;
      if (!dryRun) await ctx.storage.delete(id);
    }
    return { matched, unmatched: ids.size - matched, deleted: dryRun ? 0 : matched };
  },
});
