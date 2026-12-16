// A session's share link: the owner's "Anyone with the link" switch and its
// guest suggestions, and a signed-in viewer's redemption of a presented token.
// Each rides dispatch to the side effect of the same name (convex dispatch.ts).
import { action, asyncAction } from "./mutativeMiddleware";

type Rows = { sessions: any; conversations: any; feedConversations?: any };
type PatchRows = (draft: Rows, id: string, apply: (row: any) => void) => void;

export type ShareLinkSliceActions = {
  /** "Anyone with the link" on (a freshly minted token) or off (null). */
  setShareLink: (id: string, token: string | null) => void;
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
    redeemShareToken: asyncAction(function (this: Rows, _token: string) {}) as ShareLinkSliceActions["redeemShareToken"],
    setGuestSuggestions: action(function (this: Rows, id: string, enabled: boolean) {
      patchConversationRows(this, id, (c) => {
        c.guest_suggestions = enabled;
      });
    }),
  };
}
