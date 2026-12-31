// Asking for a restricted secret (docs/architecture/vault.md, Asking for
// access). `cast vault request` on a name the caller cannot use, or Ask for
// access on the web, files an ask: from a session the asker runs, a decision
// on that session addressed to the secret's managers; otherwise a notice to
// them. Addressing only routes the card. Who may answer is decided here, on
// the answer path (accessAskRefusal, beside secretApprovalRefusal) and again
// at settle (settleAccessAsk), whoever the card reached.

import type { Doc, Id } from "../_generated/dataModel";
import {
  ACCESS_ASK_OPTIONS,
  ACCESS_DECLINE_HOLD_MS,
  DECLINE_ACCESS,
  GIVE_FOR_SESSION,
} from "@codecast/shared/contracts/secretAccess";
import { formatVaultDeclined, formatVaultReady, isHostedAgentType } from "@codecast/shared/contracts";
import { SECRET_APPROVAL_TTL_MS, envFor } from "@codecast/shared/contracts/secrets";
import { REASON_TITLE_MAX, accessAskBody, quotedClaim } from "@codecast/shared/contracts/keyAccessCard";
import { redactSecrets } from "../redact";
import { askCore, withdrawCore } from "../sessionDecisions";
import { enqueuePendingMessage } from "../pendingMessages";
import { consumePresence, presenceRefusal } from "./presence";
import { bumpRedaction, recordSecretEvent } from "./secretApprovals";
import { managerNames, peopleWith, teamAdmins, vaultAccessFor } from "./secretAccess";
import { noticeManagers } from "./secretAccessWrites";
import { displayName } from "./displayNames";
import { carriedByAgent } from "./answerRoute";

type Ctx = { db: any; scheduler?: any };
type SecretRow = Doc<"secrets">;
type Ask = Doc<"secret_access_asks">;
type Verdict = { status: string; answer_index?: number };
type AnsweredBy = { kind: string; user_id?: Id<"users">; signed_in?: boolean; presence?: string; via?: unknown; agent_tab?: boolean };

/** The people an ask goes to: the secret's managers but the asker, else its team's admins but the asker. */
async function answerers(ctx: Ctx, row: SecretRow, asker: Id<"users">): Promise<Id<"users">[]> {
  const others = (ids: Id<"users">[]) => ids.filter((id) => String(id) !== String(asker));
  const managers = others(await peopleWith(ctx, row, "manage"));
  return managers.length ? managers : others(await teamAdmins(ctx, row.workspace));
}

/**
 * File (or join) an ask. One open ask per person and secret: a later one from
 * another of the asker's sessions joins it, a new why rewrites it. A decline
 * holds that person's asks for ACCESS_DECLINE_HOLD_MS. Returns the line the
 * caller prints, and the decision when one was filed.
 */
export async function fileAccessAsk(
  ctx: Ctx,
  row: SecretRow,
  asker: Id<"users">,
  conversation: Doc<"conversations"> | null,
  why: string,
): Promise<{ requested: true; access_ask: true; id: string; short_id: string; name: string; decision?: string; message: string } | { error: string }> {
  const now = Date.now();
  why = redactSecrets(why);
  // A give is for one account: only a session the asker runs can carry the ask.
  const session = conversation && String(conversation.user_id) === String(asker) && conversation.session_id && !isHostedAgentType(conversation.agent_type) ? conversation : null;
  const had: Ask | null = await ctx.db.query("secret_access_asks").withIndex("by_secret_user", (q: any) => q.eq("secret_id", row._id).eq("user_id", asker)).first();
  if (had?.declined_at && now - had.declined_at < ACCESS_DECLINE_HOLD_MS) {
    return { error: `${row.name}'s managers declined your ask for it today: ${await managerNames(ctx, row, asker)} can give it on the Vault page if your task still needs it` };
  }
  const people = await answerers(ctx, row, asker);
  if (!people.length) return { error: `Nobody else can give ${row.name}: ask a team admin to manage it` };
  const base = { requested: true as const, access_ask: true as const, id: String(row._id), short_id: row.short_id, name: row.name };
  const open = had && !had.declined_at ? had : null;
  const decision = open?.decision_id ? await ctx.db.get(open.decision_id) : null;
  if (open && decision?.status === "pending") {
    // Joined: this session wakes with the others, and a give covers it too.
    const also = session && String(session._id) !== String(open.conversation_id) && !(open.also_from ?? []).some((c) => String(c) === String(session._id))
      ? [...(open.also_from ?? []), session._id] : open.also_from;
    await ctx.db.patch(open._id, { why, at: now, also_from: also });
    return { ...base, decision: decision.short_id, message: `${row.name}: your ask is with ${await managerNames(ctx, row, asker)} (${decision.short_id}). End your turn dormant naming ${decision.short_id}; the answer wakes you.` };
  }
  let decisionId: Id<"session_decisions"> | undefined;
  let decisionShort: string | undefined;
  if (session) {
    // Addressed to the people who answer it, never the asker: a card the asker's own inbox never sees.
    const asked = await askCore(ctx as any, { userId: asker }, {
      session_id: String(session._id),
      question: `${displayName(await ctx.db.get(asker))} asks to use ${row.name}`,
      options: ACCESS_ASK_OPTIONS.map((label) => ({ label })),
      context_md: accessAskBody({ secret: row.name, session: session.short_id, hours: SECRET_APPROVAL_TTL_MS / 3_600_000, give: GIVE_FOR_SESSION, why }),
      category: "access",
      blocking: true,
      to: people.map(String),
    });
    if (asked && !asked.error) {
      decisionId = asked.id;
      decisionShort = asked.short_id;
      // touch_id: every client's Approve gate asks for the passkey before a give (approveNeedsPresence).
      if (row.touch_id) await ctx.db.patch(asked.id, { touch_id: true });
    }
  }
  // No session, or one whose workspace cannot address the managers (a personal one): they hear it as a notice.
  if (!decisionId) await noticeManagers(ctx, row, asker, people, `asks to use ${row.name}, saying ${quotedClaim(why, REASON_TITLE_MAX)}`);
  const fields = { why, at: now, conversation_id: session?._id, also_from: undefined, decision_id: decisionId, declined_at: undefined };
  if (had) await ctx.db.patch(had._id, fields);
  else await ctx.db.insert("secret_access_asks", { secret_id: row._id, workspace: row.workspace, user_id: asker, ...fields });
  await recordSecretEvent(ctx, row, "access_requested", { actor: asker, conversation_id: session?._id, decision_id: decisionId });
  return {
    ...base,
    decision: decisionShort,
    message: decisionShort
      ? `${row.name}: asked ${await managerNames(ctx, row, asker)} in ${decisionShort}. End your turn dormant naming ${decisionShort}; the answer wakes you, then run the same command again.`
      : `${row.name}: asked ${await managerNames(ctx, row, asker)}. They answer on the Vault page.`,
  };
}

const askOf = async (ctx: Ctx, decisionId: Id<"session_decisions">): Promise<Ask | null> =>
  await ctx.db.query("secret_access_asks").withIndex("by_decision", (q: any) => q.eq("decision_id", decisionId)).first();

const labelOf = (row: { options?: Array<{ label: string }> }, verdict: Verdict) =>
  verdict.status === "answered" ? row.options?.[verdict.answer_index ?? -1]?.label : undefined;

/**
 * Why `by` may not resolve this access ask, or null. A give is a manager's (or
 * an admin's override, with a passkey), a person signed in, never the asker,
 * never a role, a policy, a session or `--for-human`; a passkey too when the
 * secret has Passkey on. A decline or a dismissal is any manager's. The
 * asking session withdrawing its own question needs nothing.
 */
export async function accessAskRefusal(
  ctx: Ctx,
  row: { _id: Id<"session_decisions">; options?: Array<{ label: string }> },
  by: AnsweredBy,
  verdict?: Verdict,
): Promise<string | null> {
  const ask = await askOf(ctx, row._id);
  if (!ask) return null;
  if (verdict?.status === "withdrawn") return null;
  const secret: SecretRow | null = await ctx.db.get(ask.secret_id);
  if (!secret) return null;
  const whoCan = async () => `Only ${await managerNames(ctx, secret, by.kind === "user" ? (by.user_id ?? null) : null)} can answer this: they manage ${secret.name}`;
  if (by.kind !== "user" || !by.signed_in || carriedByAgent(by) || !by.user_id) return "An access ask is answered by a person who manages the secret, signed in on the web or the phone";
  if (String(by.user_id) === String(ask.user_id)) return "You asked for it: one of its managers answers";
  const judge = await vaultAccessFor(ctx, by.user_id);
  const manages = judge.roleOf(secret) === "manage";
  if (!manages && !judge.isAdminOf(secret)) return await whoCan();
  const label = verdict ? labelOf(row, verdict) : undefined;
  const gives = !verdict || label === GIVE_FOR_SESSION;
  // The same passkey every surface's Approve runs: `approve` on this decision (passkeys.ts presenceSubject).
  // A decision card asks for a passkey only when the secret has Passkey on, so an admin's override from a card
  // that sent none is pointed at the Asked for card on the Vault page, which asks for one.
  if (gives && !manages && !by.presence) return `You give ${secret.name} as an admin override: give it from Asked for on the Vault page, which confirms with your passkey`;
  if (gives && (!manages || secret.touch_id)) return await presenceRefusal(ctx, by.user_id, "approve", String(row._id), by.presence as any);
  return null;
}

/**
 * The ask was answered. A give writes what it gives and wakes every session
 * that asked; a decline holds the asker's asks for a day and tells them no; a
 * withdrawal drops the ask. Checked again here, whoever the card reached.
 */
export async function settleAccessAsk(
  ctx: Ctx,
  row: { _id: Id<"session_decisions">; options?: Array<{ label: string }> },
  verdict: Verdict,
  by: AnsweredBy,
  now: number,
): Promise<void> {
  const ask = await askOf(ctx, row._id);
  if (!ask) return;
  const secret: SecretRow | null = await ctx.db.get(ask.secret_id);
  if (!secret) return;
  if (verdict.status === "withdrawn") {
    await ctx.db.delete(ask._id);
    return;
  }
  if (await accessAskRefusal(ctx, row, by, verdict)) return;
  const actor = by.user_id!;
  const label = labelOf(row, verdict);
  const sessions = [ask.conversation_id, ...(ask.also_from ?? [])].filter((c): c is Id<"conversations"> => !!c);
  if (label === GIVE_FOR_SESSION) {
    const judge = await vaultAccessFor(ctx, actor);
    if (judge.roleOf(secret) !== "manage" || secret.touch_id) {
      if (await consumePresence(ctx, actor, "approve", String(row._id), by.presence as any)) return;
    }
    {
      for (const c of sessions) {
        const had = await ctx.db.query("secret_approvals").withIndex("by_secret_conversation", (q: any) => q.eq("secret_id", secret._id).eq("conversation_id", c)).first();
        // An older card still open on this session for this secret answers to nothing now: withdraw it.
        if (had?.status === "pending" && String(had.decision_id) !== String(row._id)) {
          const old = await ctx.db.get(had.decision_id);
          if (old?.status === "pending") await withdrawCore(ctx as any, old, now, undefined, `${secret.name} was given to this session`);
        }
        const fields = { decision_id: row._id, status: "approved" as const, approved_by: actor, at: now, via: "give" as const, outside: undefined, purpose: undefined, why: undefined };
        if (had) await ctx.db.patch(had._id, fields);
        else await ctx.db.insert("secret_approvals", { secret_id: secret._id, workspace: secret.workspace, conversation_id: c, ...fields });
      }
      await bumpRedaction(ctx, secret.workspace);
    }
    await recordSecretEvent(ctx, secret, "access_given", { actor, conversation_id: ask.conversation_id, decision_id: row._id, detail: `for ${sessions.length} session${sessions.length === 1 ? "" : "s"}` });
    await ctx.db.delete(ask._id);
    // The decision's own session hears its answer; the sessions that joined hear the ready line.
    await tell(ctx, sessions.filter((c) => String(c) !== String(ask.conversation_id)), actor, formatVaultReady({ short_id: secret.short_id, name: secret.name, kind: secret.kind, vars: envFor(secret).map((b) => b.var), sites: secret.sites, has_otp: !!secret.has_otp }), `vault-access:${String(secret._id)}:${now}`);
    return;
  }
  // Decline or dismiss: no for a day.
  await ctx.db.patch(ask._id, { declined_at: now });
  await recordSecretEvent(ctx, secret, "access_declined", { actor, conversation_id: ask.conversation_id, decision_id: row._id });
  if (label === DECLINE_ACCESS) await tell(ctx, sessions.filter((c) => String(c) !== String(ask.conversation_id)), actor, formatVaultDeclined(secret.name), `vault-access-declined:${String(secret._id)}:${now}`);
}

/** Wake the asker's sessions with a line from the person who answered. The decision's own session hears its answer already. */
async function tell(ctx: Ctx, sessions: Id<"conversations">[], from: Id<"users">, content: string, clientId: string) {
  for (const id of sessions) {
    const conversation = await ctx.db.get(id);
    if (conversation) await enqueuePendingMessage(ctx as any, conversation, from, { content, client_id: `${clientId}:${String(id)}`, human: true, wake_cause: "approval" });
  }
}

/**
 * Close the open asks of `users` on a secret: given (they can use it now: a
 * grant, or a group they joined) or declined by a manager. Each ask's card, if
 * still open, is withdrawn, and every session that asked hears the outcome.
 */
export async function closeAsks(ctx: Ctx, secret: SecretRow, users: ReadonlySet<string>, actor: Id<"users">, outcome: "given" | "declined"): Promise<number> {
  const now = Date.now();
  let closed = 0;
  for (const u of users) {
    const ask: Ask | null = await ctx.db.query("secret_access_asks").withIndex("by_secret_user", (q: any) => q.eq("secret_id", secret._id).eq("user_id", u as Id<"users">)).first();
    if (!ask || ask.declined_at) continue;
    const decision = ask.decision_id ? await ctx.db.get(ask.decision_id) : null;
    // Settled first and detached from its card, so the withdrawal's own settle finds no ask to drop.
    if (outcome === "given") await ctx.db.delete(ask._id);
    else await ctx.db.patch(ask._id, { declined_at: now, decision_id: undefined });
    if (decision?.status === "pending") await withdrawCore(ctx as any, decision, now, undefined, outcome === "given" ? `${secret.name} was given` : `${secret.name}: declined`);
    await recordSecretEvent(ctx, secret, outcome === "given" ? "access_given" : "access_declined", { actor, conversation_id: ask.conversation_id, detail: outcome === "given" ? `${displayName(await ctx.db.get(ask.user_id))}: can use` : undefined });
    const sessions = [ask.conversation_id, ...(ask.also_from ?? [])].filter((c): c is Id<"conversations"> => !!c);
    const line = outcome === "given"
      ? formatVaultReady({ short_id: secret.short_id, name: secret.name, kind: secret.kind, vars: envFor(secret).map((b) => b.var), sites: secret.sites, has_otp: !!secret.has_otp })
      : formatVaultDeclined(secret.name);
    await tell(ctx, sessions, actor, line, `vault-access-${outcome}:${String(secret._id)}:${now}`);
    closed++;
  }
  return closed;
}

/**
 * Drop asks that can no longer be answered, because the secret is going or the
 * asker left the team: the ask rows go and an open card is withdrawn with
 * `reason`, so no session waits on a decision whose Give would do nothing.
 * Without `userId`, every ask on the secret.
 */
export async function dropAccessAsks(ctx: Ctx, secretId: Id<"secrets">, userId: Id<"users"> | undefined, reason: string) {
  const now = Date.now();
  const asks: Ask[] = await ctx.db.query("secret_access_asks").withIndex("by_secret_user", (q: any) => (userId ? q.eq("secret_id", secretId).eq("user_id", userId) : q.eq("secret_id", secretId))).collect();
  for (const ask of asks) {
    await ctx.db.delete(ask._id);
    const decision = ask.decision_id ? await ctx.db.get(ask.decision_id) : null;
    if (decision?.status === "pending") await withdrawCore(ctx as any, decision, now, undefined, reason);
  }
}
