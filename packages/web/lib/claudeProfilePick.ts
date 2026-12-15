import { DispatchNotWiredError } from "../store/mutativeMiddleware";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import { withoutUndo } from "@platform/engine";

/** What a blank session is set to start under, as the picker names it. */
export type ClaudeProfilePick = { profile: string | null; model: string | null };

/**
 * The new-session picker's Claude provider profile choice. It paints the
 * session row at once; a session that exists on the server is then
 * reconfigured (the same relaunch a model pick uses) and a stub carries it into
 * its create (createSessionFromStub). `profile: null` is the default account.
 * A refusal puts the previous choice back.
 */
export async function commitClaudeProfilePick(opts: {
  conversationId: string;
  prev: ClaudeProfilePick;
  next: ClaudeProfilePick;
  notify: (message: string) => void;
}): Promise<void> {
  const { conversationId, prev, next, notify } = opts;
  const store = useInboxStore.getState();
  store.setConversationClaudeProfile(conversationId, next.profile, next.model);
  if (!isConvexId(conversationId)) return;
  try {
    await store.convCommand(conversationId, "reconfigureSession", {
      claude_profile: next.profile,
      model: next.profile ? next.model ?? "default" : "default",
    });
  } catch (err) {
    // A write parked for the outbox will apply on its own: keep the choice.
    if (err instanceof DispatchNotWiredError && err.parked) return;
    withoutUndo(() => store.setConversationClaudeProfile(conversationId, prev.profile, prev.model));
    notify(err instanceof Error ? err.message : "Failed to switch profile");
  }
}
