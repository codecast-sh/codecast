// Bringing tagged teammates into a session (convex sessionTags.ts): the
// runner confirms in the review (components/SessionTagReview), and the side
// effect of the same name grants the session to read and to send into, and
// tells them. Nothing local changes; the request card beside the composer
// follows the server. Asking to read a session shared as a summary sits here too
// (convex lib/readAccess.ts): its answer comes from the same card. Spread into the store (inboxStore).
import { action, asyncAction } from "./mutativeMiddleware";

export type SessionTagSliceActions = {
  bringIntoSession: (conversationId: string, userIds: string[]) => Promise<unknown>;
  requestReadAccess: (conversationId: string) => void;
};

export function createSessionTagSlice(): SessionTagSliceActions {
  return {
    bringIntoSession: asyncAction(function (_conversationId: string, _userIds: string[]) {}) as SessionTagSliceActions["bringIntoSession"],
    // The meta echoes it back (`read_request`, summaryOnlyConversation).
    requestReadAccess: action(function (this: { conversations: Record<string, any> }, conversationId: string) {
      const row = this.conversations[conversationId];
      if (row) row.read_request = "requested";
    }) as SessionTagSliceActions["requestReadAccess"],
  };
}
