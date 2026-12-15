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
  created: { claude_profile?: string | null; model?: string | null } | undefined,
  sent: { claude_profile?: string | null; model?: string | null },
): void {
  if (!created || sent.claude_profile === undefined) return;
  const shown = sent.claude_profile === null ? { profile: null, model: null } : { profile: sent.claude_profile, model: sent.model && sent.model !== "default" ? sent.model : null };
  const store = useInboxStore.getState();
  const row: any = store.sessions[conversationId] ?? store.conversations[conversationId];
  if ((row?.claude_profile ?? null) !== shown.profile || (row?.claude_profile_model ?? null) !== shown.model) return;
  const profile = created.claude_profile ?? null;
  const model = profile ? created.model ?? null : null;
  withoutUndo(() => store.setConversationClaudeProfile(conversationId, profile, model, { model: created.model ?? undefined }));
}
