/** The conversation's OpenCode profile, stamped on its pending messages for its runner's daemon to deliver under
 *  without reading the row again. null is "none" (a server that predates profiles leaves both fields out).
 *  Stamped only when the daemon's user is the conversation's runner (conversation.user_id): who may see a
 *  row follows the message's owner_user_id, which can be stale after a runner change, so the owner check
 *  alone could hand the new runner's profile id to the previous runner's daemon. Otherwise both fields are
 *  left out and the daemon reads as it did before profiles. Reads nothing: the row is already loaded. */
export const opencodeProfileStamp = (conversation: { user_id?: unknown; opencode_profile?: string; opencode_profile_model?: string }, daemonUserId: unknown) =>
  conversation.user_id != null && String(conversation.user_id) === String(daemonUserId)
    ? {
        conversation_opencode_profile: conversation.opencode_profile ?? null,
        conversation_opencode_profile_model: conversation.opencode_profile ? conversation.opencode_profile_model ?? null : null,
      }
    : {};

/** The stamp a row of the same conversation already carries (none, when it was left out), for the older row stamped from it. */
export const sameOpencodeProfileStamp = (row: { conversation_opencode_profile?: string | null; conversation_opencode_profile_model?: string | null }) =>
  row.conversation_opencode_profile === undefined
    ? {}
    : { conversation_opencode_profile: row.conversation_opencode_profile, conversation_opencode_profile_model: row.conversation_opencode_profile_model };
