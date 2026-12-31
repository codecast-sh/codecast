import { MAX_TURN_RESUME_ATTEMPTS } from "./turnClaims.js";
import { sandboxResumeParams, threadItemsToMessages, type ApprovalPolicy, type SandboxMode, type SandboxPolicy, type ThreadItem, type ThreadResumeParams, type ThreadResumeResponse, type Turn } from "./codexAppServer.js";
import type { RawMessage } from "./daemon.js";
import type { CodexHomePin } from "./profileShared.js";

export interface CodexTurnEnd { status: "completed" | "failed" | "interrupted"; message?: string }

export type PersistedCodexThread = {
  threadId: string;
  updatedAt: number;
  cwd?: string;
  approvalPolicy?: ApprovalPolicy;
  sandbox?: SandboxMode;
  /** The policy the server reported for this thread, recorded so a restart can
   *  reproduce it exactly. Preferred over `sandbox`, which is a coarse mode and
   *  cannot carry workspace roots or network access. */
  sandboxPolicy?: SandboxPolicy | null;
  activeTurnId?: string;
  recoveryAttempts?: number;
  /** How the saved turn ended, when the recovery found that it had or gave up on it: no turn event says so. The next turn's record drops it. */
  recoveredEnd?: CodexTurnEnd;
  /** The Codex profile the thread was started under and which of its homes it
   *  lives in. A kind, never a path. Absent for a thread with no profile. */
  profile?: CodexHomePin;
  /** The record held a `profile` this daemon could not read (an unknown home kind, a hand edit, a newer
   *  kind): which profile the thread runs under is unknown, which is not "none". Kept across saves until a
   *  resume pins the real one. */
  profileUnreadable?: true;
  /** Times in a row the server called the thread missing while its rollout sat in its home (adoptMissingThread), reset by a resume or turn that works. Not kept across a restart: the loader drops it. */
  adoptMisses?: number;
};

/**
 * What to write to disk as a thread's policy. This is the production decision,
 * shared by every persist site in the daemon.
 *
 * While an override is in flight the answer is `null`, never the previous
 * value. The previous value is the BROADER one, so reusing it would let a crash
 * or a lost response restore access the thread may no longer have. A record with
 * a null policy resumes read-only. Older versions also used absence for invalidation.
 */
export function persistedPolicyFor(input: {
  pending: boolean;
  invalidated?: boolean;
  live?: SandboxPolicy;
  previous?: SandboxPolicy | null;
}): SandboxPolicy | null | undefined {
  if (input.pending || input.invalidated) return null;
  return input.live ?? input.previous;
}

/**
 * Updates ONLY the policy on an existing record, in place.
 *
 * A policy refresh is not a lifecycle event: it must not replace the record,
 * because the rehydrate loop captures a record and re-checks it by identity to
 * detect that another path replaced the conversation's work. Replacing the
 * object here would make our own refresh indistinguishable from a real
 * replacement, and a genuine one can keep the same threadId while changing
 * activeTurnId, recoveryAttempts, cwd or approval intent.
 *
 * Returns false when there is no matching record to update, which is not a
 * failure: nothing stored is granting this thread the old policy.
 */
export function applyPolicyInPlace(
  record: PersistedCodexThread | undefined,
  threadId: string,
  policy: SandboxPolicy | null | undefined,
): boolean {
  if (!record || record.threadId !== threadId) return false;
  record.sandboxPolicy = policy ?? null;
  delete record.sandbox;
  return true;
}

/**
 * Wires policy persistence to the client's lifecycle events. Both events mean
 * "this thread's stored policy is now stale", one because the outcome is unknown
 * and one because it is newly known, so both persist the same way.
 */
export function registerPolicyPersistenceHandlers(input: {
  client: { on(event: string, listener: (threadId: string) => void): unknown };
  conversationForThread: (threadId: string) => string | undefined;
  /** Returns false when the record could not be written. */
  persist: (conversationId: string, threadId: string) => boolean;
}): void {
  // Invalidation is a BARRIER: it runs before a request that may change the
  // policy, and throwing here stops that request from reaching the socket. A
  // narrowing must never be in flight while the stored record still grants the
  // old broader access, and a swallowed write error is exactly that state.
  input.client.on("policyInvalidated", (threadId) => {
    const conversationId = input.conversationForThread(threadId);
    if (conversationId === undefined) return;
    if (!input.persist(conversationId, threadId)) {
      throw new Error(`could not persist the cleared policy for conversation ${conversationId}`);
    }
  });
  // Confirmation is best effort. A failure here leaves the record with no
  // policy, which resumes restricted: the safe direction, and not worth
  // failing a turn that the server already accepted.
  input.client.on("policyConfirmed", (threadId) => {
    const conversationId = input.conversationForThread(threadId);
    if (conversationId !== undefined) input.persist(conversationId, threadId);
  });
}

export const CODEX_RECOVERY_PROMPT = "Codecast restarted while your previous turn was still running. Continue the user's existing task from the saved conversation and current workspace. First check the results of any commands that may already have run; do not repeat completed actions. Respect any pending permission or user decision. Continue until the requested work is complete or you need the user's input.";
// The same cap as every other turn resume (turnClaims.ts).
export const MAX_CODEX_RECOVERY_ATTEMPTS = MAX_TURN_RESUME_ATTEMPTS;

/**
 * Params to bring a saved thread back, reproducing the policy it actually ran
 * under. A recorded `sandboxPolicy` is authoritative and restores writable roots
 * and network access; a legacy record carrying only the coarse `sandbox` mode
 * replays that mode, which is the most the protocol can express for it.
 *
 * A record with NEITHER may be an invalidation from an older version and resumes read-only.
 * A null policy records invalidation and must resume read-only, even when a
 * stale coarse mode or the configured default grants broader access.
 */
export function codexResumeParams(
  record: PersistedCodexThread,
  approvalPolicy: ApprovalPolicy,
): ThreadResumeParams {
  const fromPolicy = sandboxResumeParams(record.sandboxPolicy);
  const sandbox = record.sandboxPolicy === null ? "read-only" : fromPolicy.sandbox
    ?? (record.sandboxPolicy ? "read-only" : record.sandbox ?? "read-only");
  return {
    threadId: record.threadId,
    ...(record.cwd ? { cwd: record.cwd } : {}),
    approvalPolicy,
    ...(sandbox ? { sandbox } : {}),
    ...(fromPolicy.config ? { config: fromPolicy.config } : {}),
  };
}

export function codexRecoveryAction(record: PersistedCodexThread, thread: ThreadResumeResponse["thread"]): "none" | "settled" | "active" | "continue" | "exhausted" {
  if (!record.activeTurnId) return "none";
  if (thread.status?.type === "active") return "active";
  const latest = thread.turns?.at(-1);
  if (!latest) throw new Error("Codex recovery could not inspect the last turn");
  if (latest.id !== record.activeTurnId || latest.status === "completed") return "settled";
  if (latest.status === "failed") return "settled";
  return (record.recoveryAttempts ?? 0) >= MAX_CODEX_RECOVERY_ATTEMPTS ? "exhausted" : "continue";
}

/** The profile fields of a record read back from disk. A `profile` that does not parse is not dropped
 *  silently (that would read as "none", the machine's login): the record keeps it as unknown. */
export function loadedThreadProfile(raw: { profile?: unknown; profileUnreadable?: unknown }): Pick<PersistedCodexThread, "profile" | "profileUnreadable"> {
  const p = raw.profile as { id?: unknown; home?: unknown } | null | undefined;
  if (p && typeof p.id === "string" && (p.home === "machine" || p.home === "profile")) return { profile: { id: p.id, home: p.home } };
  return p !== undefined || raw.profileUnreadable === true ? { profileUnreadable: true } : {};
}

/** What a thread record says its profile is: a profile, null for none (a record that holds no profile, as
 *  every record from before profiles does), undefined when there is no record or it holds a profile this
 *  daemon cannot read (unknown, so a caller fails closed and asks the server). */
export function recordedCodexPin(record: Pick<PersistedCodexThread, "profile" | "profileUnreadable"> | undefined): CodexHomePin | null | undefined {
  if (!record || record.profileUnreadable) return undefined;
  return record.profile ?? null;
}

export function settledCodexRecord(record: PersistedCodexThread, turnId: string): PersistedCodexThread {
  return record.activeTurnId === turnId ? { ...record, activeTurnId: undefined, recoveryAttempts: undefined } : record;
}

export const CODEX_RECOVERY_EXHAUSTED = `Codex could not continue after ${MAX_CODEX_RECOVERY_ATTEMPTS} recovery attempts. The saved conversation is intact; send a message to retry.`;

/** How a thread nobody continues ended, by its last turn. One that is neither completed nor failed was stopped. */
function settledTurnEnd(thread: ThreadResumeResponse["thread"]): CodexTurnEnd {
  const last = thread.turns?.at(-1) as { status?: string; error?: { message?: string } | null } | undefined;
  if (last?.status === "completed") return { status: "completed" };
  return last?.status === "failed" ? { status: "failed", message: last.error?.message } : { status: "interrupted" };
}

export async function recoverCodexTurn(options: {
  record: PersistedCodexThread;
  thread: ThreadResumeResponse["thread"];
  save: (record: PersistedCodexThread) => void;
  start: (input: { threadId: string; input: Array<{ type: "text"; text: string }> }) => Promise<{ turn: Turn }>;
}): Promise<ReturnType<typeof codexRecoveryAction>> {
  const { record, thread, save, start } = options;
  const action = codexRecoveryAction(record, thread);
  if (action === "settled") save({ ...settledCodexRecord(record, record.activeTurnId!), recoveredEnd: settledTurnEnd(thread) });
  if (action === "exhausted") save({ ...record, recoveredEnd: { status: "failed", message: CODEX_RECOVERY_EXHAUSTED } });
  if (action === "continue") {
    save({ ...record, recoveryAttempts: (record.recoveryAttempts ?? 0) + 1 });
    await start({ threadId: record.threadId, input: [{ type: "text", text: CODEX_RECOVERY_PROMPT }] });
  }
  return action;
}

// The streaming tail of an app-server turn: the agent message text that has
// arrived as deltas and is not yet a completed item.
export type AppServerStreamingPartial = { itemId: string; content: string };
export type AppServerPartialMessage = AppServerStreamingPartial;
export type AppServerTurnProgress = {
  threadId: string;
  model?: string;
  items: ThreadItem[];
  lastSyncedSignature?: string;
  partials: Map<string, AppServerPartialMessage>;
  partialOrder: string[];
  partialFlushTimer?: ReturnType<typeof setTimeout>;
  syncChain?: Promise<void>;
};

export function buildAppServerStreamingTailMessages(
  completedItems: ThreadItem[],
  partials: AppServerStreamingPartial[],
): RawMessage[] {
  const items: ThreadItem[] = [...completedItems];
  for (const partial of partials) {
    items.push({
      type: "agentMessage",
      id: partial.itemId,
      text: partial.content,
      phase: null,
    });
  }
  const messages = threadItemsToMessages(items) as RawMessage[];
  const tail = messages[messages.length - 1];
  if (!tail) return [];
  if (
    tail.role === "assistant" &&
    !tail.content.trim() &&
    !tail.thinking?.trim() &&
    !tail.images?.length &&
    !tail.toolCalls &&
    !tail.toolResults
  ) {
    return [];
  }
  return [tail];
}

export function rememberAppServerPartialStart(progress: AppServerTurnProgress, item: ThreadItem): void {
  if (item.type !== "agentMessage") return;
  const existing = progress.partials.get(item.id);
  if (!existing) {
    progress.partialOrder.push(item.id);
  }
  progress.partials.set(item.id, {
    itemId: item.id,
    content: existing?.content ?? item.text ?? "",
  });
}

export function appendAppServerPartialDelta(progress: AppServerTurnProgress, itemId: string, delta: string): void {
  if (!delta) return;
  const existing = progress.partials.get(itemId);
  if (!existing) {
    progress.partialOrder.push(itemId);
  }
  progress.partials.set(itemId, {
    itemId,
    content: (existing?.content ?? "") + delta,
  });
}

export function removeAppServerPartial(progress: AppServerTurnProgress, itemId: string): void {
  if (!progress.partials.delete(itemId)) return;
  progress.partialOrder = progress.partialOrder.filter((id) => id !== itemId);
  if (progress.partials.size === 0 && progress.partialFlushTimer) {
    clearTimeout(progress.partialFlushTimer);
    progress.partialFlushTimer = undefined;
  }
}

export function buildAppServerPartialMessages(progress: AppServerTurnProgress): RawMessage[] {
  const partials: AppServerStreamingPartial[] = [];
  for (const itemId of progress.partialOrder) {
    const partial = progress.partials.get(itemId);
    if (!partial) continue;
    partials.push(partial);
  }
  return buildAppServerStreamingTailMessages(progress.items, partials);
}

/** What a turn's messages say, to send them again only when they changed. */
export function buildAppServerProgressSignature(messages: RawMessage[]): string {
  return JSON.stringify(messages.map((message) => ({
    uuid: message.uuid,
    role: message.role,
    content: message.content,
    thinking: message.thinking,
    toolCalls: message.toolCalls,
    toolResults: message.toolResults,
    images: message.images,
    files: message.files,
    subtype: message.subtype,
    model: message.model,
  })));
}
