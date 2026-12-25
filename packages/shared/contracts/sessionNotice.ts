// A line the daemon writes into a conversation to tell the person something about how it opened (a
// fork that could not keep its account, a session that fell back to the terminal). It is a system
// row, subtype "informational": both apps draw it in the thread, and it is no error on the session,
// no turn of the agent and none of the person's.
//
// Its message uuid carries this prefix, fixed per event, so a retry or a restart writes it once, and
// so a fork's copy of the history leaves it behind: a notice describes how ONE session opened, and
// a later fork must not inherit it as part of the conversation.
export const SESSION_NOTICE_UUID_PREFIX = "codecast-notice:";

/** The notice of a fork's own opening: one per fork. */
export function forkNoticeUuid(conversationId: string): string {
  return `${SESSION_NOTICE_UUID_PREFIX}fork:${conversationId}`;
}

/** The notice of one backend switch: one per switch. */
export function switchNoticeUuid(conversationId: string, at: number): string {
  return `${SESSION_NOTICE_UUID_PREFIX}switch:${conversationId}:${at}`;
}

export function isSessionNoticeUuid(uuid: string | null | undefined): boolean {
  return typeof uuid === "string" && uuid.startsWith(SESSION_NOTICE_UUID_PREFIX);
}
