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
import { purgeAccountPass } from "./accountDelete";
import { subjectEnded } from "./lib/auth";
import { redeemEmailCode, sendEmailCode } from "./lib/emailProof";
import { accountHolds } from "./lib/userRefs";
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
// same address (@platform/auth's createOrUpdateUser). An Apple ID is often on
// another address than GitHub, Hide My Email gives one nobody has, and an
// account from before proof was recorded has none, so each lands the person on
// a new account with nothing in it. Here they name the address of the account they meant, enter the code
// mailed to it, and the provider sign-in moves to that account. Only an empty
// account can do this, since nothing is merged (lib/userRefs.accountHolds says
// what counts as empty). The empty account is removed with the move, and
// wherever it was still signed in is signed out (lib/auth.subjectEnded).
//
// The account being opened may never have proven its address, and a password
// sign-up does not check one, so a stranger can have made it. The mailbox is
// what the code proves, so an unproven account with a password is opened by a
// password reset first: it goes to that mailbox, ends the old password and
// proves the address.

const PROVIDER_NAMES: Record<string, string> = { apple: "Apple", "apple-native": "Apple", github: "GitHub", google: "Google" };
const providerName = (login: Doc<"authAccounts">) => PROVIDER_NAMES[login.provider] ?? login.provider;

/** The one sign-in of an account that holds nothing else, or null when the
 *  account is in use, has a password (a sign-in at its own address) or has two
 *  sign-ins: the code is for one of them, and nothing says which. An Apple ID
 *  used on the web and on the phone is one sign-in in two rows. */
async function movableLogin(ctx: Pick<QueryCtx, "db">, user: Doc<"users">) {
  const rows = await ctx.db.query("authAccounts").withIndex("userIdAndProvider", (q) => q.eq("userId", user._id)).collect();
  if (rows.some((row) => row.provider === "password")) return null;
  const ids = new Set(rows.map((row) => `${providerName(row)}:${row.providerAccountId}`));
  if (ids.size !== 1 || (await accountHolds(ctx, user._id))) return null;
  return { id: [...ids][0], provider: providerName(rows[0]), rows };
}

const NOT_MOVABLE = "This account is in use or has more than one way to sign in, so its sign-in stays with it";

/** Whether to offer the caller to connect an existing account. */
export const canConnectAccount = query({
  args: {},
  handler: async (ctx): Promise<boolean> => {
    const userId = await getAuthUserId(ctx);
    const user = userId ? await ctx.db.get(userId) : null;
    return !!user && (await movableLogin(ctx, user)) !== null;
  },
});

/** Whether the caller's sign-in outlived its session, so the app should send
 *  them to the login page. */
export const signInEnded = query({
  args: {},
  handler: async (ctx): Promise<boolean> => {
    const identity = await ctx.auth.getUserIdentity();
    return !!identity && (await subjectEnded(ctx.db, identity.subject));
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
    const login = await movableLogin(ctx, user);
    if (!login) refuse(NOT_MOVABLE);
    return await sendEmailCode(ctx, user, { email, purpose: "connecting", login: login.id });
  },
});

/** Step two: the code proves the address, and the sign-in it was asked for
 *  moves to the account there. The next sign-in opens it. */
export const confirmAccountConnect = mutation({
  args: { email: v.string(), code: v.string() },
  handler: async (ctx, args): Promise<{ connected: true } | { connected: false; error: string }> => {
    const user = await me(ctx);
    const email = normalize(args.email);
    // Asked again: the account may have been used, or signed in to another way, since the code went out.
    const login = await movableLogin(ctx, user);
    if (!login) refuse(NOT_MOVABLE);
    const check = await redeemEmailCode(ctx, user, email, args.code, login.id);
    if (!check.ok) return { connected: false, error: check.message };

    const others = (await ctx.db.query("users").withIndex("email", (q) => q.eq("email", email)).collect())
      .filter((other) => other._id !== user._id);
    // An earlier try may have left another empty account at the address: the one in use is meant.
    const used = [];
    for (const other of others) if (await accountHolds(ctx, other._id)) used.push(other);
    const target = others.length === 1 ? others[0] : used.length === 1 ? used[0] : null;
    if (!target) refuse(others.length === 0 ? "No other account signs in with that address" : "More than one account has that address, so write to support");

    const theirs = await ctx.db.query("authAccounts").withIndex("userIdAndProvider", (q) => q.eq("userId", target._id)).collect();
    const proven = !!target.emailVerificationTime || theirs.some((row) => normalize(row.emailVerified) === email);
    if (!proven && theirs.some((row) => row.provider === "password")) {
      refuse("That account has a password and its email was never confirmed. Reset the password on codecast.sh, then sign in with the new one");
    }
    for (const row of login.rows) await ctx.db.patch(row._id, { userId: target._id });
    // Proven from here on, so the next provider sign-in at this address joins it by itself.
    const now = Date.now();
    await ctx.db.patch(target._id, { emailVerificationTime: target.emailVerificationTime ?? now });
    // Nobody can open the empty account now, so it goes at once with its setup
    // tokens and sessions. Any rows past one pass follow in the background.
    if (await purgeAccountPass(ctx, user._id)) {
      if (await ctx.db.get(user._id)) await ctx.db.delete(user._id);
      await ctx.scheduler.runAfter(0, internal.accountDelete.purgeAccount, { user_id: user._id });
    }
    await ctx.scheduler.runAfter(0, internal.emails.send.sendSignInAdded, {
      email,
      provider: login.provider,
      added_at: now,
      settings_url: `${siteUrl()}/settings/accounts`,
    });
    return { connected: true };
  },
});
