// Proving a signed-in person holds an email address: a six digit code mailed
// to the address and entered back here. For the account's own address that
// sets `users.emailVerificationTime` (which lib/workDomain's emailProven
// reads): password sign-up does not verify the address, so this is how such
// an account proves it later. Its callers: finding your team by work email
// (teamDiscovery.ts), the Free allowance of the hosted assistant
// (assistant/freeGate.ts), and accountEmail.ts, which mails the code to
// another address: one the account is moving to, or one an existing account
// signs in with that this sign-in should open.
//
// One code per person at a time (work_email_codes), stored hashed, good for
// CODE_TTL_MS and MAX_CODE_ATTEMPTS tries, and at most CODES_PER_HOUR mailed.
// A code opens only the address it was mailed to: one sent to a new address
// never proves the current one, and the reverse. A code that opens an existing
// account also names the one sign-in it was asked for, and moves no other.
//
// A refusal is a ConvexError carrying the sentence the person reads, which a
// production deployment passes through (a plain Error's message it hides).
// A WRONG CODE IS NOT A REFUSAL: it is returned. The try it cost is a write,
// and a mutation that throws rolls its writes back, so a thrown "not right"
// never counted and six digits could be guessed without limit. Every caller
// returns the failed check to its client and lets the mutation commit.
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { getAuthSessionId } from "@convex-dev/auth/server";
import { ConvexError } from "convex/values";
import { internal } from "../_generated/api";
import { bumpWindow } from "../ipRateLimit";
import { endUnprovenAccess } from "./accountAccess";
import { sha256Hex } from "./hash";

export const CODE_TTL_MS = 15 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;
const CODES_PER_HOUR = 5;

/** Hex SHA-256 of a code, as stored. */
const sha256 = sha256Hex;

function sixDigits(): string {
  const [n] = crypto.getRandomValues(new Uint32Array(1));
  return String(100000 + (n % 900000));
}

// A code that opens an existing account is guessed at by whoever asks for one,
// from as many accounts as they like, so it is far too long to guess. No I, O,
// 0 or 1: 32 letters, 50 bits.
const CONNECT_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CONNECT_LENGTH = 10;
/** Codes one address can be mailed in an hour to open its account, whoever
 *  asks. Each takes MAX_CODE_ATTEMPTS tries, so this caps the tries too. */
const CONNECT_CODES_PER_ADDRESS = 10;

function connectCode(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(CONNECT_LENGTH)), (b) => CONNECT_LETTERS[b & 31]).join("");
}

function codeRow(ctx: Pick<MutationCtx, "db">, user: Doc<"users">) {
  return ctx.db.query("work_email_codes").withIndex("by_user", (q) => q.eq("user_id", user._id)).first();
}

function refuse(message: string): never {
  throw new ConvexError({ message });
}

/** True while the person holds a code for their current address that can
 *  still be entered. */
export async function hasLiveCode(ctx: Pick<MutationCtx, "db">, user: Doc<"users">, now = Date.now()): Promise<boolean> {
  const row = await codeRow(ctx, user);
  return !!row && !row.connecting && row.email === user.email && row.expires_at > now && row.attempts < MAX_CODE_ATTEMPTS;
}

/** Mails a fresh code, replacing any earlier one: to the person's account
 *  email to prove it, or to `other.email`, worded for what the code there does:
 *  move the account to it, or connect this sign-in to its account. Throws when there is no address or they asked too often
 *  this hour. */
export async function sendEmailCode(ctx: MutationCtx, user: Doc<"users">, other?: { email: string; purpose: "moving" } | { email: string; purpose: "connecting"; login: string }): Promise<{ sent_to: string }> {
  const email = other?.email ?? user.email;
  if (!email) refuse("This account has no email address to confirm");
  const limit = await bumpWindow(ctx.db, `work-email-code:${user._id}`, CODES_PER_HOUR, 60 * 60 * 1000);
  if (!limit.ok) refuse("Too many codes this hour, try again later");
  const connecting = other?.purpose === "connecting" ? other.login : undefined;
  if (connecting) {
    const perAddress = await bumpWindow(ctx.db, `connect-code:${email}`, CONNECT_CODES_PER_ADDRESS, 60 * 60 * 1000);
    if (!perAddress.ok) refuse("Too many codes this hour, try again later");
  }
  const code = connecting ? connectCode() : sixDigits();
  const row = { user_id: user._id, email, code_hash: await sha256(code), expires_at: Date.now() + CODE_TTL_MS, attempts: 0, connecting };
  const existing = await codeRow(ctx, user);
  if (existing) await ctx.db.patch(existing._id, row);
  else await ctx.db.insert("work_email_codes", row);
  await ctx.scheduler.runAfter(0, internal.teamDiscovery.deliverWorkEmailCode, { email, code, ...(other ? { [other.purpose]: true } : {}) });
  return { sent_to: email };
}

/** What entering a code came to. A wrong code is returned, never thrown: see
 *  the header. */
export type CodeCheck = { ok: true } | { ok: false; message: string };

/** Spends the code this person was mailed at `email`. Throws when there is
 *  no usable code for that address (none, another address's, one mailed for the other
 *  purpose or to move another sign-in than `connecting`, expired, out of tries); returns the failed check, with the try counted, when the digits
 *  are wrong. */
export async function redeemEmailCode(ctx: MutationCtx, user: Doc<"users">, email: string | undefined, code: string, connecting?: string): Promise<CodeCheck> {
  const row = await codeRow(ctx, user);
  if (!row || !email || row.connecting !== connecting || row.email !== email || Date.now() > row.expires_at) refuse("That code expired, send a new one");
  if (row.attempts >= MAX_CODE_ATTEMPTS) refuse("Too many tries, send a new code");
  const typed = connecting ? code.toUpperCase().replace(/[^A-Z0-9]/g, "") : code.trim();
  if (row.code_hash !== (await sha256(typed))) {
    await ctx.db.patch(row._id, { attempts: row.attempts + 1 });
    return { ok: false, message: "That code is not right" };
  }
  await ctx.db.delete(row._id);
  return { ok: true };
}

/** Proves the account email with the code it was sent. */
export async function confirmEmailCode(ctx: MutationCtx, user: Doc<"users">, code: string): Promise<CodeCheck> {
  const check = await redeemEmailCode(ctx, user, user.email, code);
  if (check.ok && user.emailVerificationTime == null) {
    // Only the signed-in session that submitted the code proved mailbox access.
    await endUnprovenAccess(ctx, user, await getAuthSessionId(ctx));
    await ctx.db.patch(user._id, { emailVerificationTime: Date.now() });
  }
  return check;
}
