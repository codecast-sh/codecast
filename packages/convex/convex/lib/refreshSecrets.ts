// What makes a refresh token a secret (docs/architecture/vault.md "Signing
// people in"). The library's is `<refresh row id>|<session id>`, two ids that
// are in the database as they are. A third, random part is added to each one
// `store` hands out, and only its hash is kept, in `refresh_secrets`.
//
// A token without the third part is from before. It is taken only for a row
// that has no hash, and only until its session has used one that has: a client
// that asks again because the answer never arrived still has the old one, so
// handing out a new one closes nothing.
import { encodeBase64 } from "@platform/crypto/base64";
import { internal } from "../_generated/api";
import type { MutationCtx } from "../_generated/server";
import type { Id } from "../_generated/dataModel";
import { sha256Hex } from "./hash";

/** Set to `refuse` once few clients still hold an old one: each signs in again once. */
export const OLD_REFRESH_ENV = "SIGN_IN_OLD_REFRESH_TOKENS";
/** How long after the first use of a new one another tab may still send an old one. */
export const OLD_REFRESH_GRACE_MS = 2 * 60_000;
// One row is handed out again to every tab that sends its parent, each time with a new secret.
const SECRETS_PER_ROW = 100;

type Ctx = { db: MutationCtx["db"] };
type Parts = { row: Id<"authRefreshTokens">; session: Id<"authSessions">; secret?: string };

function partsOf(ctx: Ctx, refreshToken: string): Parts | null {
  const [rowId = "", sessionId = "", secret, ...more] = refreshToken.split("|");
  const row = ctx.db.normalizeId("authRefreshTokens", rowId);
  const session = ctx.db.normalizeId("authSessions", sessionId);
  return row && session && !more.length ? { row, session, ...(secret ? { secret } : {}) } : null;
}

const secretsOf = (ctx: Ctx, row: Parts["row"]) => ctx.db.query("refresh_secrets").withIndex("by_token", (q) => q.eq("refresh_token_id", row)).first();
const firstUseIn = async (ctx: Ctx, session: Parts["session"]) =>
  (await ctx.db.query("refresh_secrets").withIndex("by_session", (q) => q.eq("session_id", session).gt("used_at", 0)).first())?.used_at;

/** Whether a presented refresh token is one that was handed out. False changes nothing: whoever sends a wrong one cannot end the session. */
export async function admitRefreshToken(ctx: Ctx, refreshToken: string, now = Date.now()): Promise<boolean> {
  const parts = partsOf(ctx, refreshToken);
  if (!parts) return false;
  // The library ends the named session on a missing or mismatched row.
  if ((await ctx.db.get(parts.row))?.sessionId !== parts.session) return false;
  const held = await secretsOf(ctx, parts.row);
  if (held) {
    if (held.session_id !== parts.session || !parts.secret || !held.hashes.includes(await sha256Hex(parts.secret))) return false;
    if (held.used_at === undefined) await ctx.db.patch(held._id, { used_at: now });
    return true;
  }
  if (parts.secret || process.env[OLD_REFRESH_ENV]?.trim() === "refuse") return false;
  const closed = await firstUseIn(ctx, parts.session);
  return closed === undefined || now < closed + OLD_REFRESH_GRACE_MS;
}

/** A refresh token the library made, with its secret part. */
export async function withSecret(ctx: Ctx, refreshToken: string): Promise<string> {
  const parts = partsOf(ctx, refreshToken);
  if (!parts) throw new Error("the sign-in library made a refresh token of another shape");
  const secret = encodeBase64(crypto.getRandomValues(new Uint8Array(32)), "base64url");
  const hash = await sha256Hex(secret);
  const held = await secretsOf(ctx, parts.row);
  if (held) await ctx.db.patch(held._id, { hashes: [...held.hashes, hash].slice(-SECRETS_PER_ROW) });
  else await ctx.db.insert("refresh_secrets", { refresh_token_id: parts.row, session_id: parts.session, hashes: [hash] });
  return `${parts.row}|${parts.session}|${secret}`;
}

/** Forget the secrets of the sessions among these that are gone, in the background: a long session has thousands. */
export async function forgetEndedSessions(ctx: Ctx & Pick<MutationCtx, "scheduler">, sessions: Iterable<Id<"authSessions">>): Promise<void> {
  for (const session_id of new Set(sessions)) {
    if (!(await ctx.db.get(session_id))) await ctx.scheduler.runAfter(0, internal.refreshSecrets.forget, { session_id });
  }
}
