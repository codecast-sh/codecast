import {
  AGENT_MODEL_CONFIG,
  cloudAgentProviderOfConversation,
  findModelOption,
  modelAgentKey,
  modelFitsAgent,
  modelOptionKey,
} from "@codecast/shared/contracts";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import { DispatchNotWiredError } from "../store/mutativeMiddleware";
// The engine, not web's undoStack, whose load installs sonner as the notifier (the phone reaches this file).
import { withoutUndo } from "@platform/engine";

// modelOptionKey ("claude-opus-4-8" → "opus") is pure contract logic — it lives
// in @codecast/shared/contracts now (the store's create path needs it too). Kept
// re-exported here so existing importers (the pickers, the mobile chip) are
// unaffected.
export { modelFitsAgent, modelOptionKey };

export function effortGlyph(effort: string | undefined | null): string {
  switch (effort) {
    case "low": return "○";
    case "medium": return "◐";
    case "high": return "●";
    case "ultra": case "max": case "xhigh": return "◈";
    default: return "";
  }
}

/**
 * True when codecast can change this session's model: its agent has a model
 * rail, and it is not a cloud agent (the provider picks the model, and a
 * `/model` message would reach it as a prompt). Every surface that offers the
 * model picker asks this.
 */
export function canControlModel(agentType: string | undefined, sessionId: string | null | undefined, model: string | null | undefined): boolean {
  return !!AGENT_MODEL_CONFIG[modelAgentKey(agentType)] && !cloudAgentProviderOfConversation(agentType, sessionId, model);
}

/**
 * The in-session commands that apply a model/effort selection to a running
 * agent, one message each. "default" for the model means the agent's own saved
 * default (`/model default`); an unknown key yields nothing.
 */
export function modelSwitchMessages(
  agentType: string | undefined,
  sel: { model?: string; effort?: string },
): string[] {
  if (!AGENT_MODEL_CONFIG[modelAgentKey(agentType)]?.midSession) return [];
  const out: string[] = [];
  if (sel.model !== undefined) {
    const alias = sel.model === "default" ? "default" : findModelOption(agentType, sel.model)?.cliAlias;
    if (alias) out.push(`/model ${alias}`);
  }
  if (sel.effort !== undefined) out.push(`/effort ${sel.effort}`);
  return out;
}

/**
 * Whether a session is still blank: nothing in it yet, so a model/effort pick
 * is a launch preference (reconfigureSession) rather than a live switch. The
 * row's message_count lags a send by a server round trip, while the server
 * already counts the message, so a message the person sent that is still
 * pending here (in flight, or settled before its echo arrived) makes the
 * session live too. A failed send never reached the server, and a local queue
 * row (Ctrl+Enter) has not been sent, so neither counts. Every picker asks
 * this, so the label it shows and the path the pick takes agree.
 */
export function isBlankSession(
  messageCount: number | null | undefined,
  pending: ReadonlyArray<{ role?: string; _isFailed?: true; _isLocalQueue?: true }> | undefined,
): boolean {
  if ((messageCount ?? 0) > 0) return false;
  return !pending?.some((m) => m.role === "user" && !m._isFailed && !m._isLocalQueue);
}

/** isBlankSession for a mounted picker, re-rendered when a send starts. */
export function useIsBlankSession(conversationId: string | null | undefined, messageCount: number | null | undefined): boolean {
  return useInboxStore((s) => isBlankSession(messageCount, conversationId ? s.pendingMessages?.[conversationId] : undefined));
}

// The server's refusal when a reconfigure meets a session that already has a
// message (conversations.ts reconfigureSession): the client saw it blank, but a
// message got there first.
const RECONFIGURE_REFUSED = "Cannot reconfigure session with messages";

export async function commitModelChange(opts: {
  conversationId: string;
  agentType: string | undefined;
  current: { model?: string | null; effort?: string | null };
  sel: { model?: string; effort?: string };
  blank: boolean;
  notify: (message: string) => void;
}): Promise<void> {
  const { conversationId, agentType, current, sel, notify } = opts;
  const store = useInboxStore.getState();
  // The caller's blank comes from the row's message_count; a first message
  // still on its way makes the session live (isBlankSession).
  const blank = opts.blank && isBlankSession(0, store.pendingMessages?.[conversationId]);
  const agentKey = modelAgentKey(agentType);
  const prev = { model: current.model ?? null, effort: current.effort ?? null };

  // Optimistic local stamp — the durable confirmation is the transcript echo
  // (live rail) or, for a blank session, the model/effort the create launches
  // with. Runs first so the picker reflects the choice instantly on every rail,
  // including a not-yet-created stub.
  store.setConversationModel(conversationId, {
    ...(sel.model !== undefined
      ? { model: sel.model === "default" ? null : (agentKey === "claude" ? `claude-${sel.model}` : sel.model) }
      : {}),
    ...(sel.effort !== undefined ? { effort: sel.effort === "default" ? null : sel.effort } : {}),
  });

  if (!blank) {
    await applyLive();
    return;
  }

  // Blank session whose server row doesn't exist yet (the deferred compose stub,
  // or an in-flight optimistic create): the choice is purely a launch preference.
  // The local stamp above sticks to the stub row and createSessionFromStub folds
  // model/effort into the create — no server round-trip, no "not ready" error.
  // Mirrors how the agent switcher in the same row treats a stub id.
  if (!isConvexId(conversationId)) return;

  try {
    await store.convCommand(conversationId, "reconfigureSession", sel);
  } catch (err) {
    // Parked-unwired means the write is queued and WILL apply on the next
    // outbox drain — reverting the local stamp here would make the UI disagree
    // with the server the moment it lands. Keep the choice; stay quiet.
    if (err instanceof DispatchNotWiredError && err.parked) return;
    // The session started under us (a message reached the server that this
    // window had not seen): the pick still stands, applied in place.
    if (err instanceof Error && err.message.includes(RECONFIGURE_REFUSED)) {
      notify("This session has started, so your pick applies in place");
      await applyLive();
      return;
    }
    revert(err instanceof Error ? err.message : "Failed to switch model");
  }

  function revert(message: string) {
    // Taking back our own stamp, not a choice of the user's: no undo entry.
    withoutUndo(() => store.setConversationModel(conversationId, prev));
    notify(message);
  }

  async function applyLive(): Promise<void> {
    if (AGENT_MODEL_CONFIG[agentKey]?.midSession) {
      // Live rail: the switch IS a message. addOptimisticMessage + sendMessage is
      // the standard composer pair (the same two-step the decision queue and the
      // blocked-session "continue" use), so delivery, retry and failure honesty
      // are all inherited from the outbox — including on a stub id, which the
      // pending-message rekey carries over to the real conversation.
      const messages = modelSwitchMessages(agentType, sel);
      if (messages.length === 0) return revert("This model can't be switched in a running session");
      for (const content of messages) {
        const clientId = store.addOptimisticMessage(conversationId, content);
        store.sendMessage(conversationId, content, undefined, clientId);
      }
      return;
    }
    if (!isConvexId(conversationId)) return;
    try {
      await store.convCommand(conversationId, "switchSessionAgent", sel);
    } catch (err) {
      if (err instanceof DispatchNotWiredError && err.parked) return;
      revert(err instanceof Error ? err.message : "Failed to switch model");
    }
  }
}
