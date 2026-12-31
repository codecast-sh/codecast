import { toast } from "sonner";
import { blockedHeadlineCause } from "@codecast/convex/convex/ccAccountsShared";
import { keptStoppedText } from "@codecast/shared/contracts";
import { tActive } from "@codecast/shared/i18n";
import { apiErrorBadge } from "./apiErrorBadge";
import { leftPinnedLine, nothingToContinue, switchedLine } from "./limitContinue";
import { requestAccountSwitchCommand } from "./sessionCommands";
import { useInboxStore, type InboxSession } from "../store/inboxStore";
import { isParkedDispatchError } from "../store/mutativeMiddleware";

/** Label for a group of blocked sessions listed outside any machine lane
 *  (e.g. safety stops and/or full-context sessions beside a waiting machine),
 *  derived strictly from those rows themselves — never from the fleet headline. */
export function unlanedGroupLabel(rows: readonly InboxSession[]): string {
  const kinds = [...new Set(rows.map((s) => s.pending_api_error_kind ?? "limit"))];
  if (kinds.length === 1) {
    if (kinds[0] === "safety") return tActive("{count} safety stops", { count: rows.length });
    return `${rows.length} · ${blockedHeadlineCause([...rows])}`;
  }
  const labels = kinds.map(
    (k) => apiErrorBadge(k)?.label ?? blockedHeadlineCause([{ pending_api_error_kind: k }]),
  );
  return `${rows.length} · ${labels.join(", ")}`;
}

// Revive on the account the machine is signed into NOW: no swap. The
// server sends each session the delivery it needs — a plain "continue"
// where a message reaches it, a kill + resume first where it cannot: a
// signed-out process holds the dead token in memory, and a process pinned
// to another account's setup-token would only re-fail on that account
// (its pin is corrected before the restart, so the resume lands on this
// account). The client cannot see pins, so it never picks the delivery.
// The daemon work (keychain swap, kill, restart, re-queue) is inherently
// remote, but the user's gesture renders instantly, in every acted session at
// once: the "continue" each one is about to receive is painted into its local
// message cache NOW, and the sessions are stamped as revive-in-flight
// (classification moves them to WORKING, the pill count and the blocked chips
// drop). Both land before anything is awaited; the await only powers the
// outcome toast.
//
// The daemon still OWNS delivery here — it has to kill the process holding
// the dead token before the continue lands, an ordering the web can't
// reproduce from a plain send. So we hand it the client ids we painted with
// (continue_client_ids -> the command's client_ids), and its enqueue carries
// them: the server echo replaces each painted bubble instead of doubling it.
// The nonce makes the ids unique to THIS gesture, so a revive seconds after a
// continue-all can't dedupe itself away against that earlier send's row.
//
// A refusal rolls back that batch. When a stamp expires, a machine still
// waiting for room reports the session in its queue.
export async function reviveBlockedSessions({
  target,
  sessions,
  skippedWorkers,
  includeSubagents,
  dismissWorkers,
  leavePinned,
  executorLabelFor,
}: {
  target: { email?: string; profile?: string } | undefined;
  sessions: InboxSession[];
  skippedWorkers: InboxSession[];
  includeSubagents: boolean;
  dismissWorkers: boolean;
  /** Every row was still ticked, so nobody named a trigger's pinned run: it stays on its account. A lone row is named by the press. */
  leavePinned: boolean;
  executorLabelFor: (sess: InboxSession) => string;
}): Promise<void> {
  const ids = sessions.map((sess) => sess._id);
  const store = useInboxStore.getState();
  const nonce = Math.random().toString(36).slice(2, 10);
  const clientIds: Record<string, string> = {};
  for (const id of ids) {
    clientIds[id] = `acct-revive-${nonce}-${id}`;
    store.addOptimisticMessage(id, "continue", undefined, clientIds[id]);
  }
  store.markBlockedReviveRequested(ids);
  // The skipped workers leave the blocked set NOW, the same instant the
  // acted sessions turn WORKING; the mutation persists the same clear. If it
  // fails, the next server sync re-flags whatever didn't persist (the same
  // reconciliation the dismiss button relies on).
  const skippedIds = dismissWorkers ? skippedWorkers.map((sess) => sess._id) : [];
  if (skippedIds.length > 0) store.markBlockedAcknowledged(skippedIds);
  const targetLabel = target?.email ?? target?.profile;
  try {
    const res = await requestAccountSwitchCommand({
      ...target,
      include_subagents: includeSubagents,
      continue_client_ids: clientIds,
      ...(!dismissWorkers ? { conversation_ids: ids } : {}),
      ...(leavePinned ? { leave_pinned: true } : {}),
    });
    // A machine kept for its records starts nothing: its sessions got no
    // command either, and each says so itself (session_error).
    const { kept_ids: keptIds = [], kept_on: keptOn = [] } = res as { kept_ids?: string[]; kept_on?: string[] };
    const keptText = keptStoppedText(keptIds.length, keptOn);
    const left = (res as { left_pinned_ids?: string[] }).left_pinned_ids ?? [];
    for (const id of left) store.removeOptimisticMessage(id, clientIds[id]);
    if (left.length > 0) {
      store.clearBlockedReviveRequested(left);
      toast.info(leftPinnedLine(left.length));
    }
    if (nothingToContinue(res)) {
      if (keptText) toast.info(keptText);
      for (const id of ids) store.removeOptimisticMessage(id, clientIds[id]);
      store.clearBlockedReviveRequested(ids);
      return;
    }
    for (const id of keptIds) store.removeOptimisticMessage(id, clientIds[id]);
    if (keptIds.length > 0) store.clearBlockedReviveRequested(keptIds);
    // Sessions on a machine that lacks the account got no command: their
    // painted "continue" and revive stamp must not stand.
    const unswitchable = (res as { unswitchable?: number; unswitchable_devices?: string[] }).unswitchable ?? 0;
    const unswitchableDevices = (res as { unswitchable_devices?: string[] }).unswitchable_devices ?? [];
    if (unswitchable > 0) {
      const stranded = sessions
        .filter((sess) => unswitchableDevices.includes(executorLabelFor(sess)))
        .map((sess) => sess._id);
      for (const id of stranded) store.removeOptimisticMessage(id, clientIds[id]);
      store.clearBlockedReviveRequested(stranded);
    }
    const restarted = (res as { restarted?: number }).restarted ?? 0;
    const dismissed = (res as { dismissed_subagents?: number }).dismissed_subagents ?? 0;
    toast.success(
      (targetLabel
        ? switchedLine(targetLabel, res)
        : `Sent "continue" to ${res.conversations} blocked session${res.conversations === 1 ? "" : "s"} on the current account` +
          (restarted > 0 ? ` (${restarted} restarted first)` : "")) +
        (res.unreachable > 0 ? ` (${res.unreachable} unreachable: daemon offline)` : "") +
        (dismissed > 0 ? ` · ${dismissed} skipped worker${dismissed === 1 ? "" : "s"} dismissed` : "") +
        (unswitchable > 0
          ? ` (${unswitchable} skipped: ${unswitchableDevices.join(", ")} ${unswitchableDevices.length === 1 ? "does" : "do"} not have that account saved)`
          : "") +
        (keptText ? ` · ${keptText}` : ""),
    );
  } catch (err) {
    // Parked: the outbox still delivers it, so the paint stands. Refused:
    // the dispatch-failure toast says why; take the gesture back.
    if (isParkedDispatchError(err)) return;
    for (const id of ids) store.removeOptimisticMessage(id, clientIds[id]);
    store.clearBlockedReviveRequested(ids);
  }
}
