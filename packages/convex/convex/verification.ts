/**
 * Admin-only helpers behind `cast app as-user`: sign the agent browser in as a
 * named account so a verification run has a known identity. Internal
 * functions, so only the admin key (packages/convex/run.sh) can call them.
 */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { internalMutation, internalQuery } from "./functions";
import { recordToolSignIn, recordToolSignOut } from "./lib/accessLog";
import { sameTool, TOOL_SESSION_MS, toolSessionMark } from "./lib/toolSessions";
import { forgetEndedSessions } from "./lib/refreshSecrets";
import { finishTokens, type StoredTokens } from "./lib/signInTokens";
import type { Id } from "./_generated/dataModel";

type FoundUser = { _id: Id<"users">; email?: string; name?: string } | null;

export const findUser = internalQuery({
  args: { email: v.optional(v.string()), user_id: v.optional(v.string()) },
  handler: async (ctx, args): Promise<FoundUser> => {
    if (args.user_id) {
      const user = await ctx.db.get(args.user_id as Id<"users">);
      return user ? { _id: user._id, email: user.email, name: user.name } : null;
    }
    if (!args.email) return null;
    const users = await ctx.db.query("users").collect();
    const user = users.find((u) => u.email === args.email);
    return user ? { _id: user._id, email: user.email, name: user.name } : null;
  },
});

/** The session row of a tool, marked and with its end time from its first moment. */
export const openToolSession = internalMutation({
  args: { user_id: v.id("users"), made_by: toolSessionMark },
  handler: async (ctx, { user_id, made_by }): Promise<{ session_id: Id<"authSessions">; ends_at: number }> => {
    const ends_at = Date.now() + TOOL_SESSION_MS[made_by.kind];
    return { session_id: await ctx.db.insert("authSessions", { userId: user_id, expirationTime: ends_at, made_by }), ends_at };
  },
});

/** What getAuthUserId asks in an action, which has no database: a tool's session, or null once it has ended (patches/convex-auth-tool-sessions.mjs). */
export const toolSessionOpen = internalQuery({
  args: { session_id: v.string() },
  handler: async (ctx, { session_id }): Promise<{ expirationTime: number } | null> => {
    const id = ctx.db.normalizeId("authSessions", session_id);
    const session = id && (await ctx.db.get(id));
    return session ? { expirationTime: session.expirationTime } : null;
  },
});

/** The line in the access log for a sign-in made here. */
export const noteToolSignIn = internalMutation({
  args: { user_id: v.id("users"), session_id: v.id("authSessions"), made_by: v.optional(toolSessionMark) },
  handler: async (ctx, { user_id, session_id, made_by }) => {
    await recordToolSignIn(ctx, { userId: user_id, sessionId: session_id, madeBy: made_by });
  },
});

/**
 * A real token pair for the user, minted the way a login mints one, so the
 * client's refresh path works (a hand-signed JWT dies on the first reconnect).
 * With `made_by` the session is a tool's: marked, and over within hours. A
 * checkout from before the mark sends none and gets an ordinary session.
 */
export const mintSession = internalAction({
  args: { email: v.optional(v.string()), user_id: v.optional(v.string()), made_by: v.optional(toolSessionMark) },
  handler: async (ctx, args): Promise<{ user: NonNullable<FoundUser>; token: string; refreshToken: string; session_id?: string; ends_at?: number }> => {
    const { made_by, ...who } = args;
    const user = await ctx.runQuery(internal.verification.findUser, who);
    if (!user) throw new Error(`no user for ${args.email ?? args.user_id}`);
    const session = made_by ? await ctx.runMutation(internal.verification.openToolSession, { user_id: user._id, made_by }) : undefined;
    const res: any = await ctx.runMutation(internal.auth.store, {
      args: { type: "signIn", userId: user._id, sessionId: session?.session_id, generateTokens: true },
    });
    const tokens = await finishTokens(res?.tokens as StoredTokens | null);
    if (!tokens?.token || !tokens?.refreshToken) throw new Error("auth store returned no tokens");
    // Before the tokens are handed out: a sign-in that could not be recorded is not given to anyone.
    await ctx.runMutation(internal.verification.noteToolSignIn, { user_id: user._id, session_id: res.sessionId, made_by });
    return { user, token: tokens.token, refreshToken: tokens.refreshToken, ...session };
  },
});

/**
 * End the sessions a tool made, by id. An id counts only when its row carries
 * the caller's own mark, so this never ends a person's sign-in or another
 * server's session, whatever ids it is handed. Each end is recorded before its
 * rows go, and nothing is deleted when that fails. Only the tools call this:
 * no cron, scheduled job or migration does.
 */
export const endToolSessions = internalMutation({
  args: { session_ids: v.array(v.string()), made_by: toolSessionMark },
  handler: async (ctx, { session_ids, made_by }): Promise<{ ended: number }> => {
    const ended: Id<"authSessions">[] = [];
    for (const raw of session_ids) {
      const id = ctx.db.normalizeId("authSessions", raw);
      const session = id && (await ctx.db.get(id));
      if (!session || !sameTool(session.made_by, made_by)) continue;
      await recordToolSignOut(ctx, { ...session, made_by });
      const refreshTokens = await ctx.db
        .query("authRefreshTokens")
        .withIndex("sessionIdAndParentRefreshTokenId", (q) => q.eq("sessionId", session._id))
        .collect();
      for (const token of refreshTokens) await ctx.db.delete(token._id);
      await ctx.db.delete(session._id);
      ended.push(session._id);
    }
    await forgetEndedSessions(ctx, ended);
    return { ended: ended.length };
  },
});
