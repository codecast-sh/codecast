// Tagging a person into a session (convex sessionTags.ts): after a send whose
// words @-name a teammate, the composer tells them through the side effect of
// the same name. Nothing local changes; the answer says who was told, and who
// cannot see the session yet. Spread into the store (inboxStore).
import { asyncAction } from "./mutativeMiddleware";

export type SessionTagSliceActions = {
  tagIntoSession: (conversationId: string, content: string, bringIn: string[]) => Promise<unknown>;
};

export function createSessionTagSlice(): SessionTagSliceActions {
  return {
    tagIntoSession: asyncAction(function (_conversationId: string, _content: string, _bringIn: string[]) {}) as SessionTagSliceActions["tagIntoSession"],
  };
}
