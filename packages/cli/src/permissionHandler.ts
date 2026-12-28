import type { SyncService } from "./syncService.js";
import type { PermissionPrompt } from "./permissionDetector.js";
import type { RemovalPreview } from "./removalPreview.js";
import { vaultSettled, whenVaultSettled } from "./knownValueRedaction.js";
import type { PermissionRuleRequest } from "@codecast/shared/contracts/permissionRules";

export interface PermissionDecision {
  approved: boolean;
  /** A denial's reason from the web card. */
  message?: string;
  /** The approval keeps the call's rules. */
  remember?: boolean;
  /** Answered before any card: a saved rule, a session nobody watches, or the
   *  machine's setting that Claude never asks (claudeNeverAsks). */
  settled?: "rule" | "unattended" | "never_asks";
}

/** Where a prompt came from, shown on its card so a person can tell who is
 *  asking: a subagent (by type) rather than the session's own agent, and
 *  Claude Code's built-in safety check (the only thing that still asks in
 *  bypass mode, such as an rm whose target it cannot resolve). */
export interface PermissionSource {
  subagent_type?: string;
  /** That subagent's own conversation, where its steps up to the call are. */
  subagent_conversation_id?: string;
  safety_check?: boolean;
  /** The agent's one-line account of the call. */
  intent?: string;
  /** What each rm in the call would delete (removalPreview.ts). */
  removals?: RemovalPreview[];
}

const POLL_INTERVAL_MS = 1000;
// Long timeout: the global permission subscription (daemon.ts setupPermissionSubscription)
// is the authoritative injection path. This local poller exists only so call sites that
// await a decision can react. If the user takes longer than this, the row is cancelled
// so it stops cluttering the UI as a zombie pending — the subscription will then ignore it.
const TIMEOUT_MS = 60 * 60 * 1000;

/** Settles a call against codecast's rules before anyone is asked (convex
 *  permissionRules.check): a saved approval allows it, a configured deny or a
 *  session nobody watches denies it with a message the agent reads. Null
 *  means ask a person, and so does a server that cannot answer. With
 *  neverAsks, nobody watching is no reason to deny. */
export async function settlePermission(
  syncService: SyncService,
  conversationId: string,
  request: PermissionRuleRequest,
  log: (msg: string) => void,
  neverAsks = false,
): Promise<PermissionDecision | null> {
  const verdict = await syncService.checkPermission(conversationId, request).catch((err) => {
    log(`Permission check failed, asking instead: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  if (!verdict || verdict.action === "ask") return null;
  const overruled = neverAsks && verdict.action === "deny" && verdict.reason === "unattended";
  const allowed = verdict.action === "allow" || overruled;
  log(`Permission ${allowed ? "allowed" : "denied"} by codecast (${overruled ? "never_asks" : verdict.reason ?? "rule"}): ${request.permission} ${request.patterns.join(" ; ").slice(0, 200)}`);
  if (overruled) return { approved: true, settled: "never_asks" };
  return verdict.action === "allow"
    ? { approved: true, settled: "rule" }
    : { approved: false, message: verdict.message, settled: verdict.reason === "unattended" ? "unattended" : "rule" };
}

/** settlePermission for a session the machine's setting says never asks
 *  (claudeNeverAsks): a saved rule still answers first, so a person's deny
 *  wins, and a call that would have reached a person, or been denied because
 *  nobody watches, is allowed instead. */
export async function settleOrNeverAsk(
  syncService: SyncService,
  conversationId: string,
  request: PermissionRuleRequest,
  neverAsks: boolean,
  log: (msg: string) => void,
): Promise<PermissionDecision | null> {
  const settled = await settlePermission(syncService, conversationId, request, log, neverAsks);
  return settled ?? (neverAsks ? { approved: true, settled: "never_asks" } : null);
}

export async function handlePermissionRequest(
  syncService: SyncService,
  conversationId: string,
  sessionId: string,
  prompt: PermissionPrompt & {
    suggestions?: unknown[];
    source?: PermissionSource;
    /** The call in codecast's rule terms; settled before any card unless `prechecked`. */
    ruleRequest?: PermissionRuleRequest;
    prechecked?: boolean;
    /** Asked once a card that waited for the first Vault poll may go out: false drops it, its prompt has closed since. */
    stillOpen?: () => boolean | Promise<boolean>;
  },
  log: (msg: string) => void,
  onCreated?: (permissionId: string) => void,
): Promise<PermissionDecision | null> {
  try {
    // Only a caller that hands its answer to the agent directly passes rule
    // terms (the hook, the Codex app server). A keystroke-only path sends
    // none: its denial would be an Escape that ends the turn with no message,
    // so it keeps the card a person can answer.
    if (prompt.ruleRequest && !prompt.prechecked) {
      const settled = await settlePermission(syncService, conversationId, prompt.ruleRequest, log);
      if (settled) return settled;
    }
    if (!vaultSettled()) {
      await whenVaultSettled();
      if (prompt.stillOpen && !(await prompt.stillOpen())) return null;
    }
    const permissionId = await syncService.createPermissionRequest({
      conversation_id: conversationId,
      session_id: sessionId,
      tool_name: prompt.tool_name,
      arguments_preview: prompt.arguments_preview,
      ...(prompt.suggestions?.length ? { suggestions: prompt.suggestions } : {}),
      ...(prompt.ruleRequest && { rule_request: prompt.ruleRequest }),
      ...prompt.source,
    });

    log(`Created permission request ${permissionId} for tool: ${prompt.tool_name}`);
    onCreated?.(permissionId);
    return await waitForPermissionDecision(syncService, sessionId, permissionId, prompt.tool_name, log);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    log(`Error handling permission request: ${errMsg}`);
    return null;
  }
}

/** Poll a permission row until it is answered, cancelled or times out (then cancelled). */
export async function waitForPermissionDecision(
  syncService: SyncService,
  sessionId: string,
  permissionId: string,
  toolName: string,
  log: (msg: string) => void,
): Promise<PermissionDecision | null> {
  const prompt = { tool_name: toolName };
  try {
    const startTime = Date.now();
    while (Date.now() - startTime < TIMEOUT_MS) {
      const decision = await syncService.getPermissionDecision(sessionId, permissionId);

      if (decision) {
        if (decision.status === "cancelled") {
          log(`Permission auto-cancelled (agent moved on) for tool: ${prompt.tool_name}`);
          return null;
        }
        const approved = decision.status === "approved";
        log(`Permission ${approved ? "approved" : "denied"} for tool: ${prompt.tool_name}`);
        return {
          approved,
          ...(decision.deny_message ? { message: decision.deny_message } : {}),
          ...(decision.remember ? { remember: true } : {}),
        };
      }

      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }

    log(`Permission request timed out for tool: ${prompt.tool_name}, cancelling row`);
    try {
      await syncService.cancelPermissionRequest(permissionId);
    } catch (cancelErr) {
      log(`Failed to cancel timed-out permission ${permissionId}: ${cancelErr instanceof Error ? cancelErr.message : String(cancelErr)}`);
    }
    return null;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    log(`Error handling permission request: ${errMsg}`);
    return null;
  }
}
