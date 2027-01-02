// Closed pictures: `cast image --closed` stores one, and only signed-in people
// of the workspace its session belongs to may open it. Membership is checked on
// every read, against the session as it stands then: a picture follows its
// session to another workspace and back into private, and someone who left a
// team is refused at their next one. Where the picture worker is set up
// (infra/picture-edge) a read is a pass good for a minute, asked for each time.
//
// The storage id stays in this file and its row, and lib/storageUrl.ts refuses
// it everywhere else. It never goes into an answer, an error or a log. The file's
// address leaves only sealed inside a pass (contracts/picturePass.ts).
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { MAX_IMAGE_SIZE, pictureTypeOf } from "@codecast/shared/files";
import { CLOSED_PICTURE_PAGE, CLOSED_PICTURE_ROUTE, isClosedPictureToken } from "@codecast/shared/contracts/closedPictures";
import { PICTURE_FALLBACK_PARAM, sealPicturePass, type PicturePassAnswer } from "@codecast/shared/contracts/picturePass";
import { internal } from "./_generated/api";
import { httpAction, internalQuery, query } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { checkConversationAccess } from "./privacy";
import { deleteImageUpload } from "./accountDelete";
import { verifyApiToken } from "./apiTokens";
import { findConversationByAnyRef } from "./conversationSessionLookup";
import { internalMutation } from "./functions";
import { accessStampFor, authorizedFor, heldKeysFor, isExpiredTemporary } from "./lib/accessKeys";
import { cardOpensPicture } from "./lib/decisionShots";
import { closedPictureFile, closedPictureOf } from "./lib/storageUrl";
import { siteUrl } from "./lib/siteUrl";

const byToken = (ctx: { db: any }, token: string): Promise<Doc<"closed_pictures"> | null> =>
  ctx.db.query("closed_pictures").withIndex("by_token", (q: any) => q.eq("token", token)).first();

/**
 * May this person open this picture now? The rule tasks and docs linked to a
 * session follow, and by choice not the one for reading the session: a teammate
 * who gets only its summary still opens a picture they hold the address of.
 * The promise is "people of the workspace", and a picture posted in a task
 * would otherwise stay grey for the colleagues reading that task. An owner of
 * the session opens it too, also in a private one: the session was handed to
 * them to steer, and they read every word around the picture. A decision card
 * that shows it opens it for the people its own pages open for (lib/decisionShots).
 */
async function mayOpen(ctx: { db: any }, userId: Id<"users">, picture: Doc<"closed_pictures">): Promise<boolean> {
  const session: Doc<"conversations"> | null = await ctx.db.get(picture.conversation_id);
  if (isExpiredTemporary(session)) return false;
  const stamp = await accessStampFor(ctx, "closed_pictures", picture);
  if (authorizedFor(stamp, String(userId), await heldKeysFor(ctx, userId))) return true;
  if (session && (await checkConversationAccess(ctx as any, userId, session)) === "owner") return true;
  return cardOpensPicture(ctx, userId, picture);
}

export const isClosed = internalQuery({
  args: { storage_id: v.id("_storage") },
  handler: async (ctx, args) => (await closedPictureOf(ctx, args.storage_id)) !== null,
});

type Reader = { token: string; user_id?: Id<"users">; api_token?: string };

/** "signed-out", or the picture when this person may open it, or null: for a refusal and for no picture alike. */
async function readable(ctx: { db: any }, args: Reader): Promise<"signed-out" | { storage_id: Id<"_storage">; media_type: string; user_id: Id<"users"> } | null> {
  const userId = args.api_token ? (await verifyApiToken(ctx, args.api_token))?.userId : args.user_id;
  if (!userId) return "signed-out";
  const picture = isClosedPictureToken(args.token) ? await byToken(ctx, args.token) : null;
  if (!picture || !(await mayOpen(ctx, userId, picture))) return null;
  return { storage_id: picture.storage_id, media_type: picture.media_type, user_id: userId };
}

export const forReader = internalQuery({
  args: { token: v.string(), user_id: v.optional(v.id("users")), api_token: v.optional(v.string()) },
  handler: (ctx, args) => readable(ctx, args),
});

/**
 * A pass for the picture worker, under the same check as `serve`. A query and
 * no HTTP action on purpose: an action loads far more of the deployment to
 * start, and `serve` carries the whole file through it, which slowed the
 * backend for everyone when five people opened many pictures at once
 * (ct-119080).
 */
export const pass = query({
  args: { token: v.string(), api_token: v.optional(v.string()) },
  handler: async (ctx, { token, api_token }): Promise<PicturePassAnswer> => {
    const secret = process.env.PICTURE_PASS_SECRET, url = process.env.PICTURE_EDGE_URL;
    if (!secret || !url) return "unset";
    const user_id = api_token ? undefined : ((await getAuthUserId(ctx)) ?? undefined);
    const picture = await readable(ctx, { token, api_token, user_id });
    if (!picture || picture === "signed-out") return picture;
    const file = await closedPictureFile(ctx, picture.storage_id);
    if (!file) return "unset"; // gone, or an address of another shape: `serve` answers for both
    return { url, ...(await sealPicturePass(secret, { file, type: picture.media_type, userId: picture.user_id, now: Date.now() })) };
  },
});

/** How many closed pictures a session holds, for its share dialog: they stay closed for whoever only has the link. */
export const countIn = query({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args): Promise<number> => {
    const userId = await getAuthUserId(ctx);
    const conversation = userId && (await ctx.db.get(args.conversation_id));
    if (!conversation || (await checkConversationAccess(ctx, userId, conversation)) === "denied") return 0;
    return (await ctx.db.query("closed_pictures").withIndex("by_conversation", (q) => q.eq("conversation_id", args.conversation_id)).take(100)).length;
  },
});

const uploadTarget = { api_token: v.string(), session: v.string() };

/** The caller's own session a picture is filed under, checked before any byte is stored. */
export const target = internalQuery({
  args: uploadTarget,
  handler: async (ctx, args): Promise<"signed-out" | "no-session" | "ok"> => {
    const who = await verifyApiToken(ctx, args.api_token);
    if (!who) return "signed-out";
    return (await findConversationByAnyRef(ctx, args.session, who.userId)) ? "ok" : "no-session";
  },
});

export const record = internalMutation({
  args: { ...uploadTarget, token: v.string(), storage_id: v.id("_storage"), media_type: v.string(), size: v.number() },
  handler: async (ctx, { api_token, session, ...picture }): Promise<boolean> => {
    // The account or the session can go while the bytes are being stored.
    const who = await verifyApiToken(ctx, api_token);
    const conversation = who && (await findConversationByAnyRef(ctx, session, who.userId));
    if (!conversation) return false;
    await ctx.db.insert("closed_pictures", { ...picture, user_id: who.userId, conversation_id: conversation._id, created_at: Date.now() });
    return true;
  },
});

export const remove = internalMutation({
  args: { api_token: v.string(), token: v.string() },
  handler: async (ctx, args): Promise<{ removed: true }> => {
    const who = await verifyApiToken(ctx, args.api_token);
    if (!who) throw new Error("Authentication required");
    const picture = await byToken(ctx, args.token);
    if (picture?.user_id !== who.userId) throw new Error("No closed picture of yours has this address");
    await deleteImageUpload(ctx, picture);
    return { removed: true };
  },
});

const refuse = (status: number, error: string) => Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
const NO_SESSION = "A closed picture belongs to the workspace of a session, and this session is not known here. Run the command inside a codecast session.";

/** POST the picture's bytes with `Authorization: Bearer <api token>` and `X-Codecast-Session`. Answers { url }. */
export const upload = httpAction(async (ctx, request) => {
  const api_token = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const session = request.headers.get("x-codecast-session") ?? "";
  const target = api_token ? await ctx.runQuery(internal.closedPictures.target, { api_token, session }) : "signed-out";
  if (!api_token || target === "signed-out") return refuse(401, "Authentication required");
  if (target === "no-session") return refuse(400, NO_SESSION);
  if (Number(request.headers.get("content-length")) > MAX_IMAGE_SIZE) return refuse(413, "Image exceeds 5 MB");
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_IMAGE_SIZE) return refuse(413, "Image exceeds 5 MB");
  // The bytes decide, never the name or the declared type: an SVG carries script.
  const media_type = pictureTypeOf(new Uint8Array(bytes));
  if (!media_type) return refuse(415, "A closed picture must be a PNG, JPEG, WebP or GIF");
  const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  const storage_id = await ctx.storage.store(new Blob([bytes], { type: media_type }));
  let recorded = false;
  try {
    recorded = await ctx.runMutation(internal.closedPictures.record, { api_token, session, token, storage_id, media_type, size: bytes.byteLength });
  } finally {
    if (!recorded) await ctx.storage.delete(storage_id);
  }
  return recorded ? Response.json({ url: `${siteUrl()}${CLOSED_PICTURE_PAGE}${token}` }) : refuse(400, NO_SESSION);
});

// The web app and the phone read from their own origin with a header, so the
// answer carries CORS. No cookie is read here, so any origin may ask.
const HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, X-Api-Token",
  "Access-Control-Max-Age": "86400",
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export const preflight = httpAction(async () => new Response(null, { status: 204, headers: HEADERS }));

/**
 * GET <route><token>. The app signs in with `Authorization: Bearer <jwt>`, the
 * CLI with `X-Api-Token`; a sign-in in the address is not read. Refused, deleted
 * and made up answer the same 404, byte for byte.
 */
export const serve = httpAction(async (ctx, request) => {
  const { pathname, searchParams } = new URL(request.url);
  const token = pathname.slice(CLOSED_PICTURE_ROUTE.length);
  // Readers still get their picture when the worker fails them, so this line is
  // the only sign that every one is back on the slow way.
  const insteadOf = searchParams.get(PICTURE_FALLBACK_PARAM);
  if (insteadOf && /^[a-z0-9-]{1,30}$/.test(insteadOf)) console.warn(`[closed picture] sent by the backend instead of the picture worker: ${insteadOf}`);
  const api_token = request.headers.get("X-Api-Token") ?? undefined;
  const user_id = api_token ? undefined : ((await getAuthUserId(ctx).catch(() => null)) ?? undefined);
  const picture = await ctx.runQuery(internal.closedPictures.forReader, { token, user_id, api_token });
  if (picture === "signed-out") return new Response("Sign in to open this picture", { status: 401, headers: HEADERS });
  const blob = picture && (await ctx.storage.get(picture.storage_id));
  if (!blob) return new Response("Not found", { status: 404, headers: HEADERS });
  return new Response(blob, { status: 200, headers: { ...HEADERS, "Content-Type": picture.media_type } });
});
