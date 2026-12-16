// The agents muted in a room: callRooms.agents_muted, conversation ids sorted
// and comma-joined (calls.getLiveRooms). A string rather than a list so the
// localFirst lock on a press reconciles with the server's push by equality.

export function isAgentMuted(list: string | null | undefined, conversationId: string): boolean {
  return !!list && list.split(",").includes(conversationId);
}

export function withAgentMuted(list: string | null | undefined, conversationId: string, muted: boolean): string {
  const ids = new Set((list ?? "").split(",").filter(Boolean));
  if (muted) ids.add(conversationId);
  else ids.delete(conversationId);
  return [...ids].sort().join(",");
}
