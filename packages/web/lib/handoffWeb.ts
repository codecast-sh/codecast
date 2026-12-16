import { api } from "@codecast/convex/convex/_generated/api";
import type { ConvexReactClient } from "convex/react";
import { findModelOption, type ConvexAgentType } from "@codecast/shared/contracts";
import { tActive } from "@codecast/shared/i18n";
import { toast } from "sonner";
import { useInboxStore } from "../store/inboxStore";
import { forkSessionAsAgent, sessionRowFor } from "./sessionAgentActions";

// Web caller for the session handoff action (`handoff.start`, the same action
// `cast handoff --to <agent>` runs). The action summarizes the source session
// with Haiku, composes the starting brief with `cast read` pointers, starts a
// fresh session on the chosen agent/model, and links both rows
// (handed_off_from / handed_off_to). Both web initiators (the header session
// control panel and the Cmd+K `agent_handoff` mode) funnel through here.

export interface StartHandoffArgs {
  conversation_id: string;
  /** Convex agent_type ("claude_code", "codex", …). Omitted = the source's own. */
  agent_type?: string;
  /** Picker option key ("opus", "gpt-5.5", "anthropic/claude-opus-4-8"); "default" = omit. */
  model?: string;
  effort?: string;
  /** Operator text for the new session's "Direction" section. */
  direction?: string;
}

export interface StartHandoffResult {
  conversation_id: string;
  short_id: string;
  agent_type: string;
}

/** The launch flag value for a picker key: the option's cliAlias (the same
 *  value `cast handoff --model` takes), a dynamic id as-is, nothing for
 *  "default". */
export function handoffModelFlag(agentType: string | undefined, key: string | undefined): string | undefined {
  if (!key || key === "default") return undefined;
  return findModelOption(agentType, key)?.cliAlias ?? key;
}

export async function startHandoff(
  client: Pick<ConvexReactClient, "action">,
  args: StartHandoffArgs,
): Promise<StartHandoffResult> {
  const effort = args.effort && args.effort !== "default" ? args.effort : undefined;
  const direction = args.direction?.trim() || undefined;
  const result = await client.action(api.handoff.start, {
    conversation_id: args.conversation_id,
    agent_type: args.agent_type as any,
    model: handoffModelFlag(args.agent_type, args.model),
    effort,
    direction,
  });
  const session = (result as any)?.session as { conversation_id: string; short_id: string; agent_type: string } | null;
  if (!session) throw new Error("Handoff did not start a session");
  return { conversation_id: String(session.conversation_id), short_id: session.short_id, agent_type: session.agent_type };
}

/** The one-line explanation every handoff surface shows above its submit. */
export const HANDOFF_EXPLAINER =
  "The new session starts from a Haiku brief of this one, with commands to read the rest. This session is pinned as handed off.";

// The two ways to carry a session's work into a new one, as every web surface
// runs them (the session control panel, a stuck decision card): start it, open
// it, and say so when it fails. Fork copies the whole history onto `target`;
// hand off starts from a brief of it.
export function forkAndOpen(conversationId: string, agentType: string | undefined, target: ConvexAgentType): void {
  const failed = (error: unknown) => toast.error(error instanceof Error ? error.message : tActive("Failed to fork session"));
  try {
    const fork = forkSessionAsAgent(sessionRowFor(conversationId, agentType), target);
    useInboxStore.getState().requestNavigate(fork.sessionId);
    void fork.ready.catch(failed);
  } catch (error) {
    failed(error);
  }
}

export async function handOffAndOpen(
  client: Pick<ConvexReactClient, "action">,
  conversationId: string,
  args: Omit<StartHandoffArgs, "conversation_id">,
  agentLabel: string,
): Promise<StartHandoffResult> {
  const real = useInboxStore.getState().getConvexId(conversationId) ?? conversationId;
  try {
    const res = await startHandoff(client, { ...args, conversation_id: real });
    toast.success(tActive("Handed off to {shortId} on {agent}", { shortId: res.short_id, agent: agentLabel }));
    useInboxStore.getState().requestNavigate(res.conversation_id);
    return res;
  } catch (error) {
    toast.error(error instanceof Error ? error.message : tActive("Failed to hand off"));
    throw error;
  }
}
