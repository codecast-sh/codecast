// Every transactional email Codecast sends. The three that every product needs
// (verify, password changed, welcome) come from
// @platform/email bound to codecast's BRAND. The ones below them are
// codecast's own: they name codecast products and routes, so they stay here and
// use the same block DSL through the bound renderer.
//
// Copy rules: subjects say what happened and name the product; one-time codes
// lead the subject so inbox previews and OTP autofill can pick them up; every
// email states in the footer why it was received; anything the user did NOT
// initiate says clearly what to do if it wasn't them.

import { createTemplates, formatWhen, type RenderedEmail } from "@platform/email";
import { BRAND, renderEmail, type EmailBlock } from "./render";

// ---------------------------------------------------------------------------
// Auth — the generic set, with codecast's brand and its own welcome copy
// ---------------------------------------------------------------------------

const templates = createTemplates(BRAND);

export const verifyEmail = templates.verifyEmail;
export const passwordChanged = templates.passwordChanged;

export function passwordReset(args: { email: string; resetUrl: string; expiryMinutes: number }): RenderedEmail {
  return renderEmail({
    subject: "Reset your Codecast password",
    preheader: `Open the link to choose a new password. It expires in ${args.expiryMinutes} minutes.`,
    eyebrow: "password reset",
    heading: "Reset your password",
    blocks: [
      {
        kind: "text",
        value: `We received a request to reset the password for **${args.email}**. Open this link to choose a new one.`,
      },
      { kind: "button", label: "Choose a new password", url: args.resetUrl },
      { kind: "linkFallback", url: args.resetUrl },
      {
        kind: "note",
        value: `This link works once and expires in ${args.expiryMinutes} minutes. Didn't request it? Ignore this email and your password stays unchanged.`,
      },
    ],
    reason: `You received this email because a password reset was requested for ${args.email} at codecast.sh.`,
  });
}

export function welcome(args: { email: string; name?: string }): RenderedEmail {
  return templates.welcome({
    email: args.email,
    name: args.name,
    subject: "Welcome to Codecast — your agents, on air",
    preheader: "Connect your machine and every coding agent session lands in one inbox.",
    heading: "You're on the air",
    intro:
      "Codecast is mission control for your coding agents: every Claude Code and Codex session on your machines streams into one live inbox, where you can read, steer, and hand off work from anywhere.",
    blocks: [
      {
        kind: "text",
        value: "Connect your first machine — one command, about a minute:",
      },
      {
        kind: "terminal",
        lines: [
          { text: "curl -fsSL codecast.sh/install | sh", prompt: true },
          { text: "cast", prompt: true },
          { text: "# your sessions appear at codecast.sh/inbox", muted: true },
        ],
      },
      {
        kind: "text",
        value:
          "From there: search every past session like a shared memory, message any running agent, publish pages and dashboards straight from a conversation, and invite your team to see it all live.",
      },
    ],
    cta: { label: "Open your inbox", url: `${BRAND.url}/inbox` },
  });
}

// ---------------------------------------------------------------------------
// Team
// ---------------------------------------------------------------------------

export function teamInvite(args: {
  inviterName: string;
  inviterEmail?: string;
  teamName: string;
  inviteUrl: string;
  expiresAt?: number;
}): RenderedEmail {
  const inviter = args.inviterEmail
    ? `**${args.inviterName}** (${args.inviterEmail})`
    : `**${args.inviterName}**`;
  const expiryDays = args.expiresAt
    ? Math.max(1, Math.round((args.expiresAt - Date.now()) / (24 * 60 * 60 * 1000)))
    : undefined;
  return renderEmail({
    subject: `${args.inviterName} invited you to ${args.teamName} on Codecast`,
    preheader: `Join ${args.teamName} to see your team's coding agents work live.`,
    eyebrow: "team invite",
    heading: `Join ${args.teamName} on Codecast`,
    blocks: [
      {
        kind: "text",
        value: `${inviter} invited you to join **${args.teamName}** on Codecast — mission control for your team's coding agents. See teammates' live sessions, search a shared memory of past work, and steer agents together.`,
      },
      { kind: "button", label: "Accept invite", url: args.inviteUrl },
      { kind: "linkFallback", url: args.inviteUrl },
      {
        kind: "note",
        value: expiryDays
          ? `This invite link expires in ${expiryDays} day${expiryDays === 1 ? "" : "s"}. New to Codecast? The same link lets you create an account first.`
          : "New to Codecast? The same link lets you create an account first.",
      },
    ],
    reason: `You received this email because ${args.inviterName} invited you to a team at codecast.sh. Not expecting it? You can safely ignore it.`,
  });
}

// ---------------------------------------------------------------------------
// Notification digest ("while you were away")
// ---------------------------------------------------------------------------

/** One entry in the digest, fully materialized by emails/digest.ts. */
export interface DigestEntry {
  /** Bold-marked title line, e.g. "**Grace** mentioned you". */
  title: string;
  /** Muted excerpt under the title (comment text, question, preview). */
  excerpt?: string;
  /** Absolute URL into the app. */
  url: string;
  linkLabel?: string;
}

export interface DigestSection {
  /** Section heading, e.g. "Decisions waiting on you". */
  heading: string;
  entries: DigestEntry[];
}

export function notificationDigest(args: {
  subject: string;
  preheader: string;
  sections: DigestSection[];
  /** Items beyond the render cap: "…and N more in the app". */
  moreCount: number;
  settingsUrl: string;
  unsubscribeUrl: string;
}): RenderedEmail {
  const blocks: EmailBlock[] = [];
  for (let i = 0; i < args.sections.length; i++) {
    const section = args.sections[i];
    if (i > 0) blocks.push({ kind: "divider" });
    blocks.push({ kind: "subheading", value: section.heading });
    for (const e of section.entries) {
      blocks.push({
        kind: "item",
        title: e.title,
        excerpt: e.excerpt,
        url: e.url,
        linkLabel: e.linkLabel,
      });
    }
  }
  if (args.moreCount > 0) {
    blocks.push({
      kind: "note",
      value: `…and ${args.moreCount} more waiting in [your inbox](${BRAND.url}/notifications).`,
    });
  }
  blocks.push({ kind: "button", label: "Open Codecast", url: `${BRAND.url}/inbox` });
  return renderEmail({
    subject: args.subject,
    preheader: args.preheader,
    eyebrow: "while you were away",
    heading: "Since you've been gone",
    blocks,
    reason: `You received this because these were waiting unseen in your Codecast inbox. [Email settings](${args.settingsUrl}) · [Unsubscribe](${args.unsubscribeUrl})`,
  });
}

// ---------------------------------------------------------------------------
// Published pages
// ---------------------------------------------------------------------------

export function artifactComment(args: {
  pageTitle: string;
  pageUrl: string;
  commenterName: string;
  commentText: string;
  ownerEmail: string;
}): RenderedEmail {
  // Long comments get trimmed — the email is a notification, not the thread.
  const excerpt =
    args.commentText.length > 400 ? `${args.commentText.slice(0, 400)}…` : args.commentText;
  return renderEmail({
    subject: `New comment on "${args.pageTitle}"`,
    preheader: `${args.commenterName}: ${excerpt.slice(0, 90)}`,
    eyebrow: "published page",
    heading: `New comment on ${args.pageTitle}`,
    blocks: [
      { kind: "quote", value: excerpt, by: args.commenterName },
      { kind: "button", label: "View & reply", url: args.pageUrl },
      { kind: "linkFallback", url: args.pageUrl },
    ],
    reason: `You received this email because you own this published page on codecast.sh.`,
  });
}

// ---------------------------------------------------------------------------
// Security
// ---------------------------------------------------------------------------

/** A person's first passkey was added (passkeys.ts): it confirms Vault actions from now on, so one they did not add is an alarm. */
export function passkeyAdded(args: { email: string; passkeyName: string; addedAt: number; settingsUrl: string }): RenderedEmail {
  return renderEmail({
    subject: "A passkey was added to your Codecast account",
    preheader: "If this was you, no action is needed.",
    eyebrow: "security",
    heading: "Passkey added",
    blocks: [
      { kind: "text", value: "A passkey was added to your Codecast account. It confirms revealing an Ask first secret, approving its use and switching Ask first off. An account's first passkey starts a day after it was added." },
      {
        kind: "meta",
        rows: [
          { label: "account", value: args.email },
          { label: "passkey", value: args.passkeyName },
          { label: "when", value: formatWhen(args.addedAt) },
        ],
      },
      { kind: "text", value: "If this was you, no action is needed." },
      { kind: "text", value: "If this **wasn't** you, remove the passkey in Settings now: whoever added it could confirm those actions as you." },
      { kind: "button", label: "Review passkeys", url: args.settingsUrl },
    ],
    reason: `You received this security notice because a passkey was added to ${args.email} at codecast.sh.`,
  });
}

/** The code that moves an account to a new sign-in address (accountEmail.ts), mailed to that new address. Not the sign-up wording: the account exists, and the code decides which address it answers to. */
export function confirmNewEmail(args: { code: string; email: string; expiryMinutes: number }): RenderedEmail {
  return renderEmail({
    subject: `${args.code} is your Codecast code to change your email`,
    preheader: `Enter this code to sign in to Codecast as ${args.email}. It expires in ${args.expiryMinutes} minutes.`,
    eyebrow: "change your email",
    heading: "Confirm your new address",
    blocks: [
      { kind: "text", value: `Enter this code in Settings to make **${args.email}** the address your Codecast account signs in with.` },
      { kind: "code", code: args.code, hint: `expires in ${args.expiryMinutes} minutes` },
      { kind: "note", value: "Didn't ask for this? You can safely ignore this email: nothing changes without the code." },
    ],
    reason: `You received this because someone signed in to Codecast asked to use ${args.email} as their account email.`,
  });
}

/** The code that lets a sign-in which landed on a new, empty account open the account at this address (accountEmail.ts). */
export function connectAccount(args: { code: string; email: string; expiryMinutes: number }): RenderedEmail {
  return renderEmail({
    subject: `${args.code} is your Codecast code to connect a sign-in`,
    preheader: `Enter this code to open your account from the new sign-in. It expires in ${args.expiryMinutes} minutes.`,
    eyebrow: "connect a sign-in",
    heading: "Connect your account",
    blocks: [
      { kind: "text", value: `Enter this code in the app and the sign-in you just used will open the Codecast account at **${args.email}**.` },
      { kind: "code", code: args.code, hint: `expires in ${args.expiryMinutes} minutes` },
      { kind: "note", value: "Didn't ask for this? Do not share the code: whoever enters it can open your account. Nothing changes without it." },
    ],
    reason: `You received this because someone signed in to Codecast asked to connect to the account at ${args.email}.`,
  });
}

/** A sign-in was connected to an account that already existed (accountEmail.ts), mailed to that account. */
export function signInAdded(args: { email: string; provider: string; addedAt: number; settingsUrl: string }): RenderedEmail {
  return renderEmail({
    subject: "A new sign-in was added to your Codecast account",
    preheader: "If this was you, no action is needed.",
    eyebrow: "security",
    heading: "New sign-in added",
    blocks: [
      { kind: "text", value: `Your Codecast account can now be opened with ${args.provider}. A code sent to this address confirmed it.` },
      {
        kind: "meta",
        rows: [
          { label: "account", value: args.email },
          { label: "sign-in", value: args.provider },
          { label: "when", value: formatWhen(args.addedAt) },
        ],
      },
      { kind: "text", value: "If this was you, no action is needed. If it **wasn't** you, someone else can read your email: secure that mailbox first, then review your account." },
      { kind: "button", label: "Review your account", url: args.settingsUrl },
    ],
    reason: `You received this security notice because a sign-in was added to ${args.email} at codecast.sh.`,
  });
}

/** An account moved to a new sign-in address (accountEmail.ts), mailed to the address it left: the one mailbox a person who did not do this still reads. */
export function emailChanged(args: { oldEmail: string; newEmail: string; changedAt: number; settingsUrl: string }): RenderedEmail {
  return renderEmail({
    subject: "Your Codecast sign-in email was changed",
    preheader: "If this was you, no action is needed.",
    eyebrow: "security",
    heading: "Your sign-in email was changed",
    blocks: [
      { kind: "text", value: "Your Codecast account now signs in with a different address. Notices go to the new address from here on, and a password sign-in uses it too." },
      {
        kind: "meta",
        rows: [
          { label: "was", value: args.oldEmail },
          { label: "now", value: args.newEmail },
          { label: "when", value: formatWhen(args.changedAt) },
        ],
      },
      { kind: "text", value: "If this was you, no action is needed." },
      { kind: "text", value: `If this **wasn't** you, someone else has access to your account. Email us at **${BRAND.supportEmail}** from this address and we will move it back.` },
      { kind: "button", label: "Review your account", url: args.settingsUrl },
    ],
    reason: `You received this security notice because ${args.oldEmail} was the sign-in address of a Codecast account until now.`,
  });
}
