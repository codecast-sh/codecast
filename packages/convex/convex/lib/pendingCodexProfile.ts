/** The conversation's Codex profile, stamped on its pending messages for its runner's daemon to deliver under
 *  without reading the row again. null is "none" (a server that predates profiles leaves both fields out).
 *  Stamped only when the daemon's user is the conversation's runner (conversation.user_id): who may see a
 *  row follows the message's owner_user_id, which can be stale after a runner change, so the owner check
 *  alone could hand the new runner's profile id to the previous runner's daemon. Otherwise both fields are
 *  left out and the daemon reads as it did before profiles. */
export const codexProfileStamp = (conversation: { user_id?: unknown; codex_profile?: string; codex_profile_model?: string }, daemonUserId: unknown) =>
  conversation.user_id != null && String(conversation.user_id) === String(daemonUserId)
    ? {
        conversation_codex_profile: conversation.codex_profile ?? null,
        conversation_codex_profile_model: conversation.codex_profile ? conversation.codex_profile_model ?? null : null,
      }
    : {};

/** The stamp a row of the same conversation already carries (none, when it was left out), for the older row stamped from it. */
export const sameCodexProfileStamp = (row: { conversation_codex_profile?: string | null; conversation_codex_profile_model?: string | null }) =>
  row.conversation_codex_profile === undefined
    ? {}
    : { conversation_codex_profile: row.conversation_codex_profile, conversation_codex_profile_model: row.conversation_codex_profile_model };
