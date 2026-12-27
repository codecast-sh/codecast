// Vault's audit trail writer, its redaction counter and the Ask first settle
// hook (docs/architecture/vault.md). A leaf: sessionDecisions settles an
// approval decision through it, and secrets.ts records every event with it,
// so neither imports the other's module graph.

import { APPROVE_FOR_SESSION, SECRET_APPROVAL_TTL_MS, type SecretReadPurpose } from "@codecast/shared/contracts/secrets";
import type { Doc, Id } from "../_generated/dataModel";
import { consumePresence, presenceRefusal } from "./presence";
import { isSessionOwner } from "../sessionOwners";
import { AGENT_TAB_REFUSED, carriedByAgent } from "./answerRoute";
import { roleFor } from "./secretAccess";
import { atLeast, isRestricted } from "@codecast/shared/contracts/secretAccess";
import { keyAccessBody, keyAccessTitle, keyRecordNote, type KeyAccessCard } from "@codecast/shared/contracts/keyAccessCard";
import { redactSecrets } from "../redact";
import { displayName } from "./displayNames";

type Ctx = { db: any };
type SecretRow = Doc<"secrets">;

// The redaction version is one counter per workspace, bumped on every change
// to what the daemon's redaction feed holds (a value written or deleted, an
// Ask first secret approved), so a daemon polls a few counter reads instead of
// decrypting every value it can read.
export const redactionCounter = (workspace: string) => `secrets-redaction:${workspace}`;

export async function bumpRedaction(ctx: Ctx, workspace: string) {
  const name = redactionCounter(workspace);
  const row = await ctx.db.query("counters").withIndex("by_name", (q: any) => q.eq("name", name)).unique();
  if (row) await ctx.db.patch(row._id, { value: row.value + 1 });
  else await ctx.db.insert("counters", { name, value: 1 });
}

export async function recordSecretEvent(
  ctx: Ctx,
  row: { _id: Id<"secrets">; workspace: string; name: string; short_id: string },
  kind: Doc<"secret_events">["kind"],
  fields: { actor?: Id<"users">; conversation_id?: Id<"conversations">; purpose?: string; decision_id?: Id<"session_decisions">; detail?: string; restricted?: boolean; at?: number } = {},
) {
  await ctx.db.insert("secret_events", {
    secret_id: row._id,
    workspace: row.workspace,
    secret_name: row.name,
    secret_short_id: row.short_id,
    kind,
    actor_user_id: fields.actor,
    conversation_id: fields.conversation_id,
    purpose: fields.purpose,
    decision_id: fields.decision_id,
    ...(fields.detail ? { detail: fields.detail } : {}),
    ...(fields.restricted ? { restricted: true } : {}),
    at: fields.at ?? Date.now(),
  });
}

/**
 * Whether `userId` may grant an Ask first approval: only the person whose
 * session asked, meaning the account that runs it or one of its owners (the
 * people its decisions wait on: a session a bot account runs is answered by
 * its owner), and for a personal secret only when that is also the secret's
 * owner. A teammate who can view a team-shared session cannot open someone's
 * secret to it.
 */
async function mayApprove(ctx: Ctx, approval: Doc<"secret_approvals">, userId: Id<"users"> | undefined): Promise<boolean> {
  if (!userId) return false;
  if (approval.workspace.startsWith("user:") && approval.workspace !== `user:${userId}`) return false;
  // Never a person whose input made the read ask (lib/secretReadGate.ts).
  if (approval.outside?.some((o) => String(o) === String(userId))) return false;
  const conversation = await ctx.db.get(approval.conversation_id);
  if (!conversation) return false;
  if (String(conversation.user_id) !== String(userId) && !(await isSessionOwner(ctx, conversation._id, userId))) return false;
  // Only someone who may use the secret opens it for a session.
  const secret = await ctx.db.get(approval.secret_id);
  return !!secret && atLeast(await roleFor(ctx, userId, secret), "use");
}

/** The pending Ask first approvals a decision was filed for, one per secret it covers (a read of several files one decision). */
export const pendingApprovals = async (ctx: Ctx, decisionId: Id<"session_decisions">): Promise<Doc<"secret_approvals">[]> =>
  (await ctx.db.query("secret_approvals").withIndex("by_decision", (q: any) => q.eq("decision_id", decisionId)).collect()).filter((a: Doc<"secret_approvals">) => a.status === "pending");

/** The first pending Ask first approval a decision was filed for, or null: the decision is the Vault's, not its asker's to reshape. */
export const pendingApproval = async (ctx: Ctx, decisionId: Id<"session_decisions">): Promise<Doc<"secret_approvals"> | null> =>
  (await pendingApprovals(ctx, decisionId))[0] ?? null;

/**
 * A card the Vault filed and settles by its words: an Ask first read the
 * person confirms with a passkey, or an access ask whose answer is read from
 * its option labels. Its asker's session may not rewrite it (edit, or the
 * same question asked again), or reordering the options would turn a Decline
 * into a give. Returns what it is, for the refusal.
 */
export async function vaultFiled(ctx: Ctx, decisionId: Id<"session_decisions">): Promise<string | null> {
  if (await pendingApproval(ctx, decisionId)) return "An Ask first decision is filed by the Vault and";
  const ask = await ctx.db.query("secret_access_asks").withIndex("by_decision", (q: any) => q.eq("decision_id", decisionId)).first();
  return ask ? "An access ask is filed by the Vault and" : null;
}

/** Whether approving these takes a passkey: one of their secrets has it on. One grant covers the whole decision. */
const needsTouchId = async (ctx: Ctx, approvals: Doc<"secret_approvals">[]) => (await Promise.all(approvals.map((a) => ctx.db.get(a.secret_id)))).some((s: any) => !!s?.touch_id);

const mayApproveAll = async (ctx: Ctx, approvals: Doc<"secret_approvals">[], userId: Id<"users"> | undefined) =>
  (await Promise.all(approvals.map((a) => mayApprove(ctx, a, userId)))).every(Boolean);

type Verdict = { status: string; answer_index?: number };

const approves = (row: { options?: Array<{ label: string }> }, verdict: Verdict) =>
  verdict.status === "answered" && row.options?.[verdict.answer_index ?? -1]?.label === APPROVE_FOR_SESSION;

/**
 * Why `by` may not resolve this decision, or null. An Ask first decision is
 * the asking session's owner's, signed in to the app (the web's resolve, or
 * its dispatch rail): an answer through an api token may be the gated agent
 * answering its own question, from its own shell with no session named, and
 * a teammate viewing the session is not the person whose secret it opens.
 * Approving one that covers a secret with Passkey on also takes an approve
 * grant for the decision (passkeys.ts), since an agent may be driving the
 * person's signed-in browser, spent with the grant string the answer carries
 * (`by.presence`); a Deny or a dismissal stays one press. With no verdict the answer is taken to approve.
 * finalizeAnswer, answerCore and the dispatch rail check it the way they
 * check hostedAnswerRefusal; settleSecretApproval uses the grant up.
 */
export async function secretApprovalRefusal(
  ctx: Ctx,
  row: { _id: Id<"session_decisions">; options?: Array<{ label: string }> },
  by: { user_id?: Id<"users">; signed_in?: boolean; presence?: string; agent_tab?: boolean },
  verdict?: Verdict,
): Promise<string | null> {
  const approvals = await pendingApprovals(ctx, row._id);
  if (!approvals.length) return null;
  if (!by.signed_in) return "An Ask first decision is a person's: answer it on the web or the phone, where you are signed in";
  if (!(await mayApproveAll(ctx, approvals, by.user_id))) return "Only the person whose session asked can answer an Ask first decision";
  if (carriedByAgent(by) && (!verdict || approves(row, verdict))) return AGENT_TAB_REFUSED;
  if ((!verdict || approves(row, verdict)) && (await needsTouchId(ctx, approvals))) return await presenceRefusal(ctx, by.user_id!, "approve", String(row._id), by.presence);
  return null;
}

/**
 * A decision an Ask first read filed was resolved. A signed-in person's
 * Approve lets that conversation read the secret from now on, and moves the
 * redaction version (the daemon's feed now holds the value); Deny or a
 * dismissal closes it, and the next read asks again. A withdrawal (the asking
 * session took it back) drops the approval and records `withdrawn`, since no
 * person denied anything. An approval by anyone
 * else (a role, a standing grant, an api token, a teammate viewing the
 * session), or one with no approve grant to use up, settles nothing and the
 * approval stays pending; the resolve paths
 * refuse those first (secretApprovalRefusal), so this is the belt to that
 * brace.
 */
export async function settleSecretApproval(
  ctx: Ctx,
  row: { _id: Id<"session_decisions">; options?: Array<{ label: string }> },
  verdict: Verdict,
  by: { kind: string; user_id?: Id<"users">; signed_in?: boolean; presence?: string },
  now: number,
): Promise<void> {
  const approvals = await pendingApprovals(ctx, row._id);
  if (!approvals.length) return;
  const approved = approves(row, verdict);
  if (approved && (by.kind !== "user" || !by.signed_in || !(await mayApproveAll(ctx, approvals, by.user_id)))) return;
  if (approved && (await needsTouchId(ctx, approvals)) && (await consumePresence(ctx, by.user_id!, "approve", String(row._id), by.presence))) return;
  const withdrawn = verdict.status === "withdrawn";
  const bumped = new Set<string>();
  for (const approval of approvals) {
    if (withdrawn) await ctx.db.delete(approval._id);
    else await ctx.db.patch(approval._id, { status: approved ? "approved" : "denied", approved_by: approved ? by.user_id : undefined, at: now });
    if (approved && !bumped.has(approval.workspace)) {
      bumped.add(approval.workspace);
      await bumpRedaction(ctx, approval.workspace);
    }
    const secret = await ctx.db.get(approval.secret_id);
    if (!secret) continue;
    await recordSecretEvent(ctx, secret, approved ? "approved" : withdrawn ? "withdrawn" : "denied", {
      actor: by.user_id,
      conversation_id: approval.conversation_id,
      decision_id: row._id,
    });
  }
}

// ── Ask first decisions ─────────────────────────────────────────────────────

const pendingOn = async (ctx: Ctx, decisionId: Id<"session_decisions">) => {
  const pending = await pendingApprovals(ctx, decisionId);
  const rows = await Promise.all(pending.map(async (approval) => ({ approval, secret: (await ctx.db.get(approval.secret_id)) as SecretRow | null })));
  return rows.filter((r): r is { approval: Doc<"secret_approvals">; secret: SecretRow } => !!r.secret);
};

/** The card's title and body for these secrets (shared/contracts/keyAccessCard.ts), with anything shaped like a credential taken out of the reason. */
export async function approvalCard(
  ctx: Ctx,
  secrets: SecretRow[],
  ask: { purpose: SecretReadPurpose; why?: string; outside: Id<"users">[]; conversation: { title?: string; short_id?: string } | null },
): Promise<{ question: string; context_md: string }> {
  const card: KeyAccessCard = {
    secrets: secrets.map((r) => ({ name: r.name, short_id: r.short_id, kind: r.kind, restricted: isRestricted(r.access as any), sites: r.sites })),
    purpose: ask.purpose,
    why: ask.why === undefined ? undefined : redactSecrets(ask.why),
    session: { title: ask.conversation?.title, short_id: ask.conversation?.short_id },
    outside: await Promise.all(ask.outside.map(async (id) => displayName(await ctx.db.get(id)))),
    hours: SECRET_APPROVAL_TTL_MS / 3_600_000,
  };
  return { question: keyAccessTitle(card), context_md: keyAccessBody(card) };
}

/** The reason on a card filed before its approvals kept one: its first paragraphs, after "Why: ". */
function reasonInContext(context: string | undefined): string | undefined {
  const cut = context?.lastIndexOf("\n\n") ?? -1;
  return context?.startsWith("Why: ") && cut > 0 ? context.slice(5, cut) : undefined;
}

/**
 * Rewrite an open Ask first decision to the secrets it still waits on: its
 * title and body name only those, and it asks for Passkey only while one of
 * them has it on. `said` is a newer reason, kept for the next rewrite. False
 * when no secret is left, so the caller withdraws it.
 */
export async function refreshApprovalDecision(ctx: Ctx, decisionId: Id<"session_decisions">, said?: { purpose: SecretReadPurpose; why: string }): Promise<boolean> {
  const pending = await pendingOn(ctx, decisionId);
  if (!pending.length) return false;
  const decision = await ctx.db.get(decisionId);
  if (decision?.status !== "pending") return true;
  if (said) for (const { approval } of pending) await ctx.db.patch(approval._id, said);
  const first = pending[0]!.approval;
  const { question, context_md } = await approvalCard(ctx, pending.map((p) => p.secret), {
    purpose: said?.purpose ?? first.purpose ?? "get",
    why: said?.why ?? (first.purpose ? first.why : reasonInContext(decision.context_md)),
    outside: distinctIds(pending.map((p) => p.approval.outside)),
    conversation: await ctx.db.get(decision.conversation_id),
  });
  const touch_id = pending.some((p) => p.secret.touch_id) || undefined;
  if (question !== decision.question || context_md !== decision.context_md || touch_id !== decision.touch_id) {
    await ctx.db.patch(decisionId, { question, context_md, touch_id, updated_at: Date.now() });
  }
  return true;
}

/** Every id in these lists once, in order. */
export const distinctIds = (lists: (Id<"users">[] | undefined)[]): Id<"users">[] => [...new Map(lists.flatMap((l) => l ?? []).map((id) => [String(id), id])).values()];

/**
 * What the secrets of a Vault card open, from their records, for this viewer.
 * The card itself is read by everyone who may read the session, and a record's
 * note is only for people who may use the secret, so the note is never written
 * on the card: it is added to the detail each viewer reads, or left out.
 */
export async function keyRecordFor(ctx: Ctx, decisionId: Id<"session_decisions">, viewerId: Id<"users">): Promise<string | null> {
  const approvals: Doc<"secret_approvals">[] = await ctx.db.query("secret_approvals").withIndex("by_decision", (q: any) => q.eq("decision_id", decisionId)).collect();
  const asked = approvals.filter((a) => a.via !== "give");
  if (!asked.length) return null;
  const secrets: SecretRow[] = (await Promise.all(asked.map((a) => ctx.db.get(a.secret_id)))).filter(Boolean);
  const roles = await Promise.all(secrets.map((r) => roleFor(ctx, viewerId, r)));
  const usable = secrets.filter((_, i) => atLeast(roles[i]!, "use"));
  return usable.length ? keyRecordNote(usable.map((r) => ({ name: r.name, note: r.note && redactSecrets(r.note) }))) : null;
}
