// A session's share link: the owner's "Anyone with the link" switch and its
// guest suggestions, and a signed-in viewer's redemption of a presented token.
// Each rides dispatch to the side effect of the same name (convex dispatch.ts).
import { action, asyncAction } from "./mutativeMiddleware";

type Rows = { sessions: any; conversations: any; feedConversations?: any; messageLinks: Record<string, MessageLinkRow> };

/** An open link to messages of a session the viewer owns (convex messageLinks.forConversation). `by`: the other owner who made it. */
export type MessageLinkRow = { _id: string; conversation_id: string; message_id: string; messages: number; preview: string; by?: string; created_at: number };
type PatchRows = (draft: Rows, id: string, apply: (row: any) => void) => void;

export type ShareLinkSliceActions = {
  /** "Anyone with the link" on (a freshly minted token) or off (null). */
  setShareLink: (id: string, token: string | null) => void;
  /** Turn off the links to single messages of a session the viewer owns: those named, or all of them. */
  turnOffMessageLinks: (id: string, linkIds?: string[]) => void;
  /** Redeem a presented share token for this viewer; awaitable so a redirect can wait on the grant. */
  redeemShareToken: (token: string) => Promise<unknown>;
  /** Let anonymous viewers of the share link suggest messages for this session. */
  setGuestSuggestions: (id: string, enabled: boolean) => void;
};

export function createShareLinkSlice(patchConversationRows: PatchRows): ShareLinkSliceActions {
  return {
    // The token is minted by the caller, not here, so the value the server
    // stores (dispatch setShareLink) is the one the draft already holds. Off
    // also clears the profile pin, which that token serves.
    setShareLink: action(function (this: Rows, id: string, token: string | null) {
      patchConversationRows(this, id, (c) => {
        c.share_token = token ?? null;
        if (!token) c.profile_pinned_at = undefined;
      });
    }),
    turnOffMessageLinks: action(function (this: Rows, id: string, linkIds?: string[]) {
      for (const row of Object.values(this.messageLinks)) {
        if (row.conversation_id === id && (!linkIds || linkIds.includes(row._id))) delete this.messageLinks[row._id];
      }
    }),
    redeemShareToken: asyncAction(function (this: Rows, _token: string) {}) as ShareLinkSliceActions["redeemShareToken"],
    setGuestSuggestions: action(function (this: Rows, id: string, enabled: boolean) {
      patchConversationRows(this, id, (c) => {
        c.guest_suggestions = enabled;
      });
    }),
  };
}
