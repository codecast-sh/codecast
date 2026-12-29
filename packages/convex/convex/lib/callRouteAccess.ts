// Who may point a call at a session. A fed session hears the room and its
// replies are copied into the room's chat, so the person who points at it has
// to be able to write to it, now and for as long as the call runs.
import type { Id } from "../_generated/dataModel";
import { sessionRoomConversationId } from "@codecast/shared/contracts";
import { findConversationByAnyRefWhere } from "../conversationSessionLookup";
import { canSendProductMessage } from "../pendingMessages";

/** The session a route names, when `userId` may feed it, else null. A session room's own session is its home: the room's
 *  door already decided who is in it. */
export async function routableSession(ctx: any, userId: Id<"users">, roomKey: string, target: string): Promise<any | null> {
  const own = sessionRoomConversationId(roomKey);
  return await findConversationByAnyRefWhere(ctx, target, async (conv: any) =>
    (!!own && String(conv._id) === own) || (await canSendProductMessage(ctx, userId, conv)));
}
