import { withoutUndo } from "@platform/engine";
import { useInboxStore } from "../store/inboxStore";

/**
 * A parked create's launch reconcile the server refused (a profile picked after
 * the create went out, to a daemon that cannot follow a profile change): the
 * server holds what the create carried, so the row and the pill go back to it
 * instead of keeping a profile the session will not run on. The failure toast
 * is the dispatch bridge's (providers.tsx), which says the server's words.
 * `created` is the row's launch snapshot taken when the create was sent, and
 * `sent` the reconcile's args. Only while the row still shows what the
 * reconcile painted: a pick made since is newer than the refusal.
 */
export function putBackCreatedProfile(
  conversationId: string,
  created: { agent_type?: string; claude_profile?: string | null; codex_profile?: string | null; opencode_profile?: string | null; model?: string | null } | undefined,
  sent: { agent_type?: string; claude_profile?: string | null; codex_profile?: string | null; opencode_profile?: string | null; model?: string | null },
): void {
  if (!created) return;
  const store = useInboxStore.getState();
  const row: any = store.sessions[conversationId] ?? store.conversations[conversationId];
  // Both are sent when the reconcile also switched the agent (the null clears the agent left): the row goes back whole.
  const agents = (["claude", "codex", "opencode"] as const).filter((agent) => sent[`${agent}_profile`] !== undefined);
  if (agents.length === 0) return;
  // The row shows the reconcile's paint, or already the create's own (the refused command took its paint back).
  const stillOurs = agents.every((agent) => {
    const field = `${agent}_profile` as const;
    const sentProfile = sent[field] as string | null;
    const painted = sentProfile === null ? { profile: null, model: null } : { profile: sentProfile, model: sent.model && sent.model !== "default" ? sent.model : null };
    const carried = { profile: created[field] ?? null, model: created[field] ? created.model ?? null : null };
    const shown = { profile: row?.[field] ?? null, model: row?.[`${field}_model`] ?? null };
    return [painted, carried].some((p) => p.profile === shown.profile && p.model === shown.model);
  });
  if (!stillOurs) return;
  const prior = { model: created.model ?? undefined };
  withoutUndo(() => {
    // The refusal leaves the server row on the agent the create made, so a switch the reconcile carried is taken back too (a profile pick after a switch is refused whole).
    // A local stamp, as switchSessionAgent's own take-back is; it clears model and effort, and the paints below restore the model.
    if (created.agent_type && sent.agent_type === row?.agent_type && row.agent_type !== created.agent_type) store.setConversationAgent(conversationId, created.agent_type);
    for (const agent of agents) {
      const profile = created[`${agent}_profile`] ?? null;
      const model = profile ? created.model ?? null : null;
      if (agent === "claude") store.setConversationClaudeProfile(conversationId, profile, model, prior);
      else if (agent === "codex") store.setConversationCodexProfile(conversationId, profile, model, prior);
      else store.setConversationOpencodeProfile(conversationId, profile, model, prior);
    }
  });
}
