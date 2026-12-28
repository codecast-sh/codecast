// Moving an account to a new sign-in address (Settings → Accounts).
//
// `users.email` was written once, by the first sign-in, and nothing rewrote
// it: someone who joined on a former company's address stayed on it, and
// everything read off the primary stayed there with them, the domain their
// team opens to coworkers (teamDiscovery.ts) first of all.
//
// The move is two steps, ask and confirm, and these rules carry it:
// - The new address is proven before anything moves: a code mailed to it,
//   entered back here (lib/emailProof). The address is then as good as one a
//   sign-in provider vouched for, so the account is stamped verified, which is
//   what lets a later Google or GitHub sign-in at that address land on this
//   account rather than a second one (@platform/auth's createOrUpdateUser).
// - A browser session only. An api token cannot ask: a leaked CLI token that
//   could move the address could then reset the password to it.
// - One account per address. An address another account signs in with is
//   refused, when asked and again when the code is entered.
// - The address it left stays on the account as an other address
//   (users.alternate_emails), so whatever resolves a person by email (a Slack
//   line, a task assignee, old commits) keeps finding them.
// - A password sign-in under the old address follows to the new one, so the
//   address a person types and the one a reset code goes to are the address
//   the account shows.
// - The old address is told, since it is the one mailbox a person who did not
//   do this still reads.
//
// Nothing else moves. A team already open to the old address's domain stays
// open to it until an admin switches it (teamDiscovery.setDiscoverable): who
// can find a team is the team's setting, not a side effect of one admin's
// account.
import { ConvexError, v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { mutation, query } from "./functions";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { redeemEmailCode, sendEmailCode } from "./lib/emailProof";
import { siteUrl } from "./lib/siteUrl";
import { settleName } from "./lib/personNaming";

function refuse(message: string): never {
  throw new ConvexError({ message });
}

function normalize(raw: string | undefined | null): string {
  return String(raw ?? "").trim().toLowerCase();
}

async function me(ctx: MutationCtx): Promise<Doc<"users">> {
  const userId = await getAuthUserId(ctx);
  const user = userId ? await ctx.db.get(userId) : null;
  if (!user) throw new Error("Not authenticated");
  return user;
}

/** Throws the sentence to show unless `email` can become this person's
 *  sign-in address. */
async function assertCanMoveTo(ctx: Pick<MutationCtx, "db">, user: Doc<"users">, email: string): Promise<void> {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) refuse("That does not look like an email address");
  if (normalize(user.email) === email) refuse("That is already your sign-in address");
  const taken = "Another account already signs in with that address";
  const owners = await ctx.db.query("users").withIndex("email", (q) => q.eq("email", email)).collect();
  if (owners.some((owner) => owner._id !== user._id)) refuse(taken);
  const login = await ctx.db
    .query("authAccounts")
    .withIndex("providerAndAccountId", (q) => q.eq("provider", "password").eq("providerAccountId", email))
    .first();
  if (login && login.userId !== user._id) refuse(taken);
}

/** Step one: mail a code to the address the account should move to. */
export const requestEmailChange = mutation({
  args: { email: v.string() },
  handler: async (ctx, args): Promise<{ sent_to: string }> => {
    const user = await me(ctx);
    const email = normalize(args.email);
    await assertCanMoveTo(ctx, user, email);
    return await sendEmailCode(ctx, user, { email, purpose: "moving" });
  },
});

/** Step two: the code proves the address, and the account moves to it. A
 *  wrong code comes back as `changed: false` with the sentence to show, so
 *  the try it cost is kept (lib/emailProof). */
export const confirmEmailChange = mutation({
  args: { email: v.string(), code: v.string() },
  handler: async (ctx, args): Promise<{ changed: true; email: string } | { changed: false; error: string }> => {
    const user = await me(ctx);
    const email = normalize(args.email);
    const check = await redeemEmailCode(ctx, user, email, args.code);
    if (!check.ok) return { changed: false, error: check.message };
    // Asked again: another account may have taken the address since the code went out.
    await assertCanMoveTo(ctx, user, email);

    const previous = normalize(user.email);
    const others = (user.alternate_emails ?? []).map(normalize).filter((other) => other && other !== email);
    if (previous && !others.includes(previous)) others.push(previous);
    const now = Date.now();
    await ctx.db.patch(user._id, { email, emailVerificationTime: now, alternate_emails: others });
    await settleName(ctx, user._id);

    if (previous) {
      const logins = await ctx.db
        .query("authAccounts")
        .withIndex("userIdAndProvider", (q) => q.eq("userId", user._id).eq("provider", "password"))
        .collect();
      for (const login of logins) {
        if (normalize(login.providerAccountId) !== previous) continue;
        await ctx.db.patch(login._id, { providerAccountId: email, emailVerified: email });
      }
      await ctx.scheduler.runAfter(0, internal.emails.send.sendEmailChanged, {
        old_email: previous,
        new_email: email,
        changed_at: now,
        settings_url: `${siteUrl()}/settings/accounts`,
      });
    }
    return { changed: true, email };
  },
});

// Opening an existing account from a sign-in that landed on a new one.
//
// A provider sign-in joins an existing account only when both sides prove the
// same address (@platform/auth's createOrUpdateUser). Apple's Hide My Email
// gives an address nobody has, and an account from before proof was recorded
// has none, so in both cases the person lands on a new account with nothing in
// it. Here they name the address of the account they meant, enter the code
// mailed to it, and the provider sign-in moves to that account. Only an empty
// account can do this: nothing is merged, so nothing can be lost.

/** Where a person's own things live. A row in any of these and the account is in use. */
const IN_USE = ["conversations", "team_memberships", "api_tokens", "tasks", "plans", "docs", "projects"] as const;

async function isEmpty(ctx: Pick<QueryCtx, "db">, userId: Doc<"users">["_id"]): Promise<boolean> {
  for (const table of IN_USE) {
    const row = await (ctx.db as any).query(table).withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).first();
    if (row) return false;
  }
  return true;
}

/** The provider sign-ins of an account that holds nothing else, or none when
 *  it is in use or has a password, which is a sign-in at its own address. */
async function movableLogins(ctx: Pick<QueryCtx, "db">, user: Doc<"users">) {
  const logins = await ctx.db.query("authAccounts").withIndex("userIdAndProvider", (q) => q.eq("userId", user._id)).collect();
  if (logins.some((login) => login.provider === "password")) return [];
  return logins.length > 0 && (await isEmpty(ctx, user._id)) ? logins : [];
}

/** Whether to offer the caller to connect an existing account. */
export const canConnectAccount = query({
  args: {},
  handler: async (ctx): Promise<boolean> => {
    const userId = await getAuthUserId(ctx);
    const user = userId ? await ctx.db.get(userId) : null;
    return !!user && (await movableLogins(ctx, user)).length > 0;
  },
});

/** Step one: mail a code to the address of the account to open. Whether one
 *  exists there is said only once the code proves the address. */
export const requestAccountConnect = mutation({
  args: { email: v.string() },
  handler: async (ctx, args): Promise<{ sent_to: string }> => {
    const user = await me(ctx);
    const email = normalize(args.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) refuse("That does not look like an email address");
    if ((await movableLogins(ctx, user)).length === 0) refuse("This account is already in use, so its sign-in stays with it");
    return await sendEmailCode(ctx, user, { email, purpose: "connecting" });
  },
});

/** Step two: the code proves the address, and the caller's provider sign-ins
 *  move to the account there. The next sign-in opens it. */
export const confirmAccountConnect = mutation({
  args: { email: v.string(), code: v.string() },
  handler: async (ctx, args): Promise<{ connected: true } | { connected: false; error: string }> => {
    const user = await me(ctx);
    const email = normalize(args.email);
    const check = await redeemEmailCode(ctx, user, email, args.code);
    if (!check.ok) return { connected: false, error: check.message };

    const logins = await movableLogins(ctx, user);
    if (logins.length === 0) refuse("This account is already in use, so its sign-in stays with it");
    const others = (await ctx.db.query("users").withIndex("email", (q) => q.eq("email", email)).collect())
      .filter((other) => other._id !== user._id);
    // An earlier try may have left another empty account at the address: the one in use is meant.
    const used = [];
    for (const other of others) if (!(await isEmpty(ctx, other._id))) used.push(other);
    const target = others.length === 1 ? others[0] : used.length === 1 ? used[0] : null;
    if (!target) refuse(others.length === 0 ? "No other account signs in with that address" : "More than one account has that address, so write to support");

    for (const login of logins) await ctx.db.patch(login._id, { userId: target._id });
    // The empty account gives up its address, or a later sign-in there would land on it again.
    await ctx.db.patch(user._id, { email: undefined, emailVerificationTime: undefined });
    await settleName(ctx, user._id);
    return { connected: true };
  },
});
