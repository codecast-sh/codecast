// Every agent's profile stamp for a pending message, in one call, so the delivery query
// (pendingMessages.ts, held to its line pin) names one helper however many agents have profiles.
// One file for both agents: each stamp is a few lines, and every file a hot entry loads counts against its closure budget.

import { localAgentTypeOf } from "@codecast/shared/contracts";

/** The conversation's Codex profile, stamped on its pending messages for its runner's daemon to deliver under
 *  without reading the row again. null is "none" (a server that predates profiles leaves both fields out).
 *  Stamped only when the daemon's user is the conversation's runner (conversation.user_id): who may see a
 *  row follows the message's owner_user_id, which can be stale after a runner change, so the owner check
 *  alone could hand the new runner's profile id to the previous runner's daemon. Otherwise both fields are
 *  left out and the daemon reads as it did before profiles. */
const codexProfileStamp = (conversation: { user_id?: unknown; codex_profile?: string; codex_profile_model?: string }, daemonUserId: unknown) =>
  conversation.user_id != null && String(conversation.user_id) === String(daemonUserId)
    ? {
        conversation_codex_profile: conversation.codex_profile ?? null,
        conversation_codex_profile_model: conversation.codex_profile ? conversation.codex_profile_model ?? null : null,
      }
    : {};

/** The stamp a row of the same conversation already carries (none, when it was left out), for the older row stamped from it. */
const sameCodexProfileStamp = (row: { conversation_codex_profile?: string | null; conversation_codex_profile_model?: string | null }) =>
  row.conversation_codex_profile === undefined
    ? {}
    : { conversation_codex_profile: row.conversation_codex_profile, conversation_codex_profile_model: row.conversation_codex_profile_model };

/** The conversation's OpenCode profile, stamped on its pending messages for its runner's daemon to deliver under
 *  without reading the row again. null is "none" (a server that predates profiles leaves both fields out).
 *  Stamped only when the daemon's user is the conversation's runner (conversation.user_id): who may see a
 *  row follows the message's owner_user_id, which can be stale after a runner change, so the owner check
 *  alone could hand the new runner's profile id to the previous runner's daemon. Otherwise both fields are
 *  left out and the daemon reads as it did before profiles. Stamped only on an OpenCode conversation too, so
 *  a row of any other agent carries exactly what it did before OpenCode profiles. Reads nothing: the row is already loaded. */
const opencodeProfileStamp = (conversation: { user_id?: unknown; agent_type?: string; opencode_profile?: string; opencode_profile_model?: string }, daemonUserId: unknown) =>
  conversation.user_id != null && String(conversation.user_id) === String(daemonUserId) && isOpencodeConversation(conversation.agent_type)
    ? {
        conversation_opencode_profile: conversation.opencode_profile ?? null,
        conversation_opencode_profile_model: conversation.opencode_profile ? conversation.opencode_profile_model ?? null : null,
      }
    : {};

/** Whether a conversation's agent is OpenCode. A hosted conversation has no local agent (localAgentTypeOf throws), so it is not. */
const isOpencodeConversation = (agentType: string | undefined) => {
  try {
    return localAgentTypeOf(agentType) === "opencode";
  } catch {
    return false;
  }
};

/** The stamp a row of the same conversation already carries (none, when it was left out), for the older row stamped from it. */
const sameOpencodeProfileStamp = (row: { conversation_opencode_profile?: string | null; conversation_opencode_profile_model?: string | null }) =>
  row.conversation_opencode_profile === undefined
    ? {}
    : { conversation_opencode_profile: row.conversation_opencode_profile, conversation_opencode_profile_model: row.conversation_opencode_profile_model };

type Stampable = { user_id?: unknown; agent_type?: string; codex_profile?: string; codex_profile_model?: string; opencode_profile?: string; opencode_profile_model?: string };

/** The stamps of the conversation `conversation`, for the daemon of `daemonUserId` (its runner's, or none). */
export const profileStamps = (conversation: Stampable, daemonUserId: unknown) => ({
  ...codexProfileStamp(conversation, daemonUserId),
  ...opencodeProfileStamp(conversation, daemonUserId),
});

/** The stamps a row of the same conversation already carries, for the older row stamped from it. */
export const sameProfileStamps = (row: Parameters<typeof sameCodexProfileStamp>[0] & Parameters<typeof sameOpencodeProfileStamp>[0]) => ({
  ...sameCodexProfileStamp(row),
  ...sameOpencodeProfileStamp(row),
});
