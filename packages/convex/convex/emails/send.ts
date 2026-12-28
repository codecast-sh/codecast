// Outbound email delivery. One send helper (Resend) + the internal actions
// that flows schedule. Templates live in emails/templates.ts; nothing here
// builds HTML.
//
// All sending is fire-and-forget from the caller's point of view: mutations
// schedule these actions with ctx.scheduler.runAfter(0, ...) so a Resend
// outage can never fail or slow a user-facing write.

import { v } from "convex/values";
import { resendTransportForBrand, senderAddress } from "@platform/email";
import { internal } from "../_generated/api";
import { internalAction, internalMutation, mutation } from "../functions";
import { BRAND, type RenderedEmail } from "./render";
import {
  emailChanged,
  passkeyAdded,
  passwordChanged,
  signInAdded,
  teamInvite,
  welcome,
} from "./templates";

export const EMAIL_FROM = senderAddress(BRAND);

/**
 * Deliver a rendered email via Resend. `tag` labels the template in the
 * Resend dashboard so per-template deliverability is visible. `opts.headers`
 * carries per-message headers (List-Unsubscribe for the digest).
 *
 * The transport is @platform/email's: same HTTP call the resend SDK made, with
 * the key injected. It warns and skips when the key is absent, so auth and team
 * flows stay usable on dev deployments. The key is read per send, not at import,
 * because Convex actions get their env at run time.
 */
export async function deliver(
  to: string,
  email: RenderedEmail,
  tag: string,
  opts?: { headers?: Record<string, string> },
): Promise<void> {
  const transport = resendTransportForBrand(BRAND, process.env.RESEND_API_KEY);
  await transport.send({ to, ...email }, { tag, headers: opts?.headers });
}

// ---------------------------------------------------------------------------
// Internal actions (scheduled by mutations / auth callbacks)
// ---------------------------------------------------------------------------

export const sendWelcome = internalAction({
  args: { email: v.string(), name: v.optional(v.string()) },
  handler: async (_ctx, args) => {
    await deliver(args.email, welcome({ email: args.email, name: args.name }), "welcome");
  },
});

export const sendTeamInvite = internalAction({
  args: {
    to: v.string(),
    inviter_name: v.string(),
    inviter_email: v.optional(v.string()),
    team_name: v.string(),
    invite_url: v.string(),
    expires_at: v.optional(v.number()),
  },
  handler: async (_ctx, args) => {
    await deliver(
      args.to,
      teamInvite({
        inviterName: args.inviter_name,
        inviterEmail: args.inviter_email,
        teamName: args.team_name,
        inviteUrl: args.invite_url,
        expiresAt: args.expires_at,
      }),
      "team-invite",
    );
  },
});

export const sendPasswordChanged = internalAction({
  args: { email: v.string(), changed_at: v.number() },
  handler: async (_ctx, args) => {
    await deliver(
      args.email,
      passwordChanged({ email: args.email, changedAt: args.changed_at }),
      "password-changed",
    );
  },
});

export const sendPasskeyAdded = internalAction({
  args: { email: v.string(), passkey_name: v.string(), added_at: v.number(), settings_url: v.string() },
  handler: async (_ctx, args) => {
    await deliver(
      args.email,
      passkeyAdded({ email: args.email, passkeyName: args.passkey_name, addedAt: args.added_at, settingsUrl: args.settings_url }),
      "passkey-added",
    );
  },
});

export const sendSignInAdded = internalAction({
  args: { email: v.string(), provider: v.string(), added_at: v.number(), settings_url: v.string() },
  handler: async (_ctx, args) => {
    await deliver(
      args.email,
      signInAdded({ email: args.email, provider: args.provider, addedAt: args.added_at, settingsUrl: args.settings_url }),
      "sign-in-added",
    );
  },
});

export const sendEmailChanged = internalAction({
  args: { old_email: v.string(), new_email: v.string(), changed_at: v.number(), settings_url: v.string() },
  handler: async (_ctx, args) => {
    await deliver(
      args.old_email,
      emailChanged({ oldEmail: args.old_email, newEmail: args.new_email, changedAt: args.changed_at, settingsUrl: args.settings_url }),
      "email-changed",
    );
  },
});

/**
 * A password was just reset: mail the security notice to the person's own
 * address. auth.ts runs this inside the sign-in action that stored the new
 * password, so the notice does not depend on what the client does next.
 */
export const passwordWasReset = internalMutation({
  args: { user_id: v.id("users") },
  handler: async (ctx, args) => {
    const user = await ctx.db.get(args.user_id);
    if (!user?.email) return;
    await ctx.scheduler.runAfter(0, internal.emails.send.sendPasswordChanged, {
      email: user.email,
      changed_at: Date.now(),
    });
  },
});

/**
 * Tabs opened before the notice moved to the server still call this after a
 * reset. It does nothing, because passwordWasReset has already mailed them.
 */
export const notifyPasswordChanged = mutation({
  args: {},
  handler: async () => {},
});
