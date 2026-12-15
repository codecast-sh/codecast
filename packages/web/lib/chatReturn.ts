// The way back from a chat that interrupted a page (ct-112102).
//
// An arriving message's pop-up and a teammate's face in the header both open
// chat over whatever the person was doing. That chat's own history entry
// carries the page it interrupted, so the chat header can offer one control
// back to it. Chat reached on purpose (the sidebar, the rail, a link, a cold
// load) has no such entry and shows nothing.
import { useInboxStore } from "../store/inboxStore";
import { pageTitleParts } from "./pageTitle";

export type ChatReturn = { path: string; name: string; channelId: string };
type ChatReturnState = { chatReturn: ChatReturn };

const channelOf = (chatPath: string) => chatPath.split(/[?#]/)[0].split("/")[2] ?? "";

/** The history state to push with a chat path an interruption opens: the
 *  page the window shows now, by its exact address and its name. */
export function chatReturnState(chatPath: string): ChatReturnState | undefined {
  if (typeof window === "undefined") return undefined;
  const path = window.location.pathname + window.location.search;
  const { surface, thing } = pageTitleParts(path, useInboxStore.getState());
  return { chatReturn: { path, name: thing || surface, channelId: channelOf(chatPath) } };
}

/** The way back for the chat entry the window is on, if an interruption
 *  opened it on this channel. Read from the entry itself: a tab navigation
 *  writes history directly, where react-router's location does not hear it. */
export function currentChatReturn(channelId: string | null | undefined): ChatReturn | null {
  if (typeof window === "undefined" || !channelId) return null;
  const back = (window.history.state?.usr as Partial<ChatReturnState> | undefined)?.chatReturn;
  return back && back.channelId === channelId && typeof back.path === "string" ? back : null;
}
