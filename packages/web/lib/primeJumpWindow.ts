import { api } from "@codecast/convex/convex/_generated/api";
import { aroundWindowArgs, primeAroundWindow } from "../hooks/inboxWarm";
import { isConvexId } from "../store/inboxStore";
import { httpQuery } from "./httpQuery";
import { shareTokenArg } from "./shareTokenScope";
import { CONVEX_URL } from "./convexUrl";

/** Fetch the window a jump to `center` will open, over HTTP, into the cache
 *  the jump reads first (primeAroundWindow). The message navigator and the
 *  sidebar's bookmarks both call this. Without a sign-in token or a share
 *  token there is nothing to read with yet (the first frames after a load,
 *  before the token is read from storage), so it fetches nothing then. */
export function primeJumpWindow(conversationId: string, center: number, token: string | null | undefined): void {
  if (!isConvexId(conversationId)) return;
  if (!token && !shareTokenArg(conversationId).share_token) return;
  primeAroundWindow(conversationId, center, () =>
    httpQuery(api.conversations.getMessagesAroundTimestamp, aroundWindowArgs(conversationId, center), token, CONVEX_URL));
}
