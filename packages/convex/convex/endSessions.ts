// Signs everybody out at once (docs/architecture/vault.md "If a copy may have
// been read"). By hand, and only on a person's word.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { internalMutation, internalQuery } from "./functions";

const PAGE = 200;
// Below the ten minutes an action has: what is left is for the next run.
const RUN_MS = 8 * 60_000;

// Sessions first: a refresh token without its session refreshes nothing.
const SIGN_INS = ["authSessions", "authRefreshTokens", "refresh_secrets"] as const;
/** What machines, CLIs and connected agents hold. */
const TOKENS = ["api_tokens", "mcp_grants"] as const;
const table = v.union(...[...SIGN_INS, ...TOKENS].map((t) => v.literal(t)));

export const countPage = internalQuery({
  args: { table, before: v.number(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args): Promise<{ rows: number; cursor: string | null }> => {
    const page = await ctx.db.query(args.table).withIndex("by_creation_time", (q) => q.lt("_creationTime", args.before)).paginate({ cursor: args.cursor, numItems: PAGE });
    return { rows: page.page.length, cursor: page.isDone ? null : page.continueCursor };
  },
});

export const endPage = internalMutation({
  args: { table, before: v.number() },
  handler: async (ctx, args): Promise<number> => {
    const rows = await ctx.db.query(args.table).withIndex("by_creation_time", (q) => q.lt("_creationTime", args.before)).take(PAGE);
    for (const row of rows) await ctx.db.delete(row._id);
    return rows.length;
  },
});

/**
 * End every session that began before `before` (now, unless given), with its
 * refresh tokens. Counts only and writes nothing without `dry: false`. With
 * `api_tokens: true` every CLI, machine and connected agent loses its token too,
 * and each has to be signed in again by its person. A run that was cut short
 * answers `done: false`: run it again with the `before` it answered, so nobody
 * who signed in meanwhile is signed out.
 */
export const run = internalAction({
  args: { dry: v.optional(v.boolean()), api_tokens: v.optional(v.boolean()), before: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ dry: boolean; done: boolean; before: number; rows: Record<string, number> }> => {
    const started = Date.now();
    const before = args.before ?? started;
    if (before > started) throw new Error("before is a time that has passed");
    const dry = args.dry !== false;
    const rows: Record<string, number> = {};
    for (const table of args.api_tokens === true ? [...SIGN_INS, ...TOKENS] : SIGN_INS) {
      rows[table] = 0;
      let cursor: string | null = null;
      for (let more = true; more; ) {
        if (Date.now() - started > RUN_MS) return { dry, done: false, before, rows };
        if (dry) {
          const page: { rows: number; cursor: string | null } = await ctx.runQuery(internal.endSessions.countPage, { table, before, cursor });
          rows[table] += page.rows;
          cursor = page.cursor;
          more = cursor !== null;
        } else {
          const ended: number = await ctx.runMutation(internal.endSessions.endPage, { table, before });
          rows[table] += ended;
          more = ended === PAGE;
        }
      }
    }
    return { dry, done: true, before, rows };
  },
});
