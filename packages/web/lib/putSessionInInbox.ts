import { isInboxMember, underOwnersModel } from "@codecast/shared/contracts";
import { useInboxStore, isSessionHidden } from "../store/inboxStore";
import { ownersChangeRefusalIn } from "../store/sessionOwnersSlice";

/** Ensure a session the person is talking to or opening from a decision lands
 *  and stays in their inbox: restore if hidden/killed, adopt if nested (flow
 *  station), and add the viewer as an owner under the owners model when not
 *  already a member (never mutating a standing role's managers or stealing a
 *  team session). Platform-free so both web and mobile can call it. */
export function putSessionInInbox(conversationId: string): void {
  const store = useInboxStore.getState();
  const row = store.sessions[conversationId];
  if (row && (isSessionHidden(row) || row.inbox_killed_at)) store.restoreSession(conversationId);
  if (row) store.adoptSession(conversationId);
  const meId = String(store.currentUser?._id ?? "");
  if (
    meId &&
    row &&
    underOwnersModel(row) &&
    !isInboxMember(row, meId) &&
    !row.standing_role_id &&
    !row.is_anchor &&
    !(row as { team_owner_team_id?: unknown }).team_owner_team_id &&
    !ownersChangeRefusalIn(store, conversationId, { add: [meId] })
  ) {
    store.applySessionOwners(conversationId, { add: [meId] }, { remove: [meId] });
  }
}
