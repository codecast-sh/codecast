// Bringing tagged teammates into a session (convex sessionTags.ts): the
// runner confirms in the review (components/SessionTagReview), and the side
// effect of the same name grants the session to read and to send into, and
// tells them. Nothing local changes; the request card beside the composer
// follows the server. Spread into the store (inboxStore).
import { asyncAction } from "./mutativeMiddleware";

export type SessionTagSliceActions = {
  bringIntoSession: (conversationId: string, userIds: string[]) => Promise<unknown>;
};

export function createSessionTagSlice(): SessionTagSliceActions {
  return {
    bringIntoSession: asyncAction(function (_conversationId: string, _userIds: string[]) {}) as SessionTagSliceActions["bringIntoSession"],
  };
}
