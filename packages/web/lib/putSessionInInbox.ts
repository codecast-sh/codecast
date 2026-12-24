import { isInboxMember, underOwnersModel } from "@codecast/shared/contracts";
import { useInboxStore, isSessionHidden } from "../store/inboxStore";
import { ownersChangeRefusalIn } from "../store/sessionOwnersSlice";

/** Bring a session back to the inbox it already belongs to: restore it if
 *  hidden or killed, adopt it if nested (a flow station). Owners stay as they
 *  are, so opening a teammate's session to read it changes nothing for them. */
export function restoreToInbox(conversationId: string): void {
  const store = useInboxStore.getState();
  const row = store.sessions[conversationId];
  if (!row) return;
  if (isSessionHidden(row) || row.inbox_killed_at) store.restoreSession(conversationId);
  store.adoptSession(conversationId);
}

/** The person is talking to this session: restore it, and under the owners
 *  model add them as an owner when it is not in their inbox yet, so its reply
 *  reaches them. Only for an answer in their own words or a "Talk to the
 *  session" press: the owner write is shared and moves who the session reports
 *  to. A standing role's managers and a team session are never touched.
 *  Platform-free so both web and mobile can call it. */
export function putSessionInInbox(conversationId: string): void {
  restoreToInbox(conversationId);
  const store = useInboxStore.getState();
  const row = store.sessions[conversationId];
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
