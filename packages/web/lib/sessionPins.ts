// "Pin session", one verb with one meaning: keep this session at the top of
// what I look at. A session in the person's inbox pins to the top of the
// inbox. Anyone else's has no card there, and its inbox pin belongs to its
// owner, so it pins to the person's own sidebar (lib/sidebarPins).
import { useInboxStore } from "../store/inboxStore";
import { sessionVerbAccessIn } from "./sessionVerbAccess";
import { inboxPinned } from "./liveEntities";
import { isPinned, togglePin } from "./sidebarPins";

/** True when "Pin session" writes the person's sidebar, not the inbox card. */
export function pinsToSidebar(state: any, id: string): boolean {
  return !!state.currentUser?._id && !!(state.sessions?.[id] ?? state.conversations?.[id]) && !sessionVerbAccessIn(state, id).triage;
}

export function isSessionPinned(state: any, id: string): boolean {
  return pinsToSidebar(state, id) ? isPinned(state, "session", id) : inboxPinned(state, id);
}

export function toggleSessionPin(id: string): void {
  const state = useInboxStore.getState();
  if (!pinsToSidebar(state, id)) { state.pinSession(id); return; }
  togglePin("session", id, state.sessions[id]?.title || (state.conversations[id] as any)?.title || "Session");
}
