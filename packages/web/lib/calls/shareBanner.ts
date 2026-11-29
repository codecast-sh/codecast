import { firstName } from "../../components/calls/speakers";
import { teamMembersOf } from "../activeTeam";
import { isCallPanelWindow, notifyNative } from "../desktop";
import { memberDisplayName } from "../liveEntities";
import { useInboxStore } from "../../store/inboxStore";
import { getCallStageOpen } from "./callStage";
import { toastsHiddenHere } from "./sayRefusal";

// A TEAMMATE STARTED SHARING THEIR SCREEN, said as a system banner.
//
// Most of a call is spent in another app with the faces floating over it,
// and a share starting changed nothing there but a tile on a stage nobody
// had open. So the window holding the room says it the way it says a knock:
// a system banner, shown whatever is focused (`force`), because "the app is
// in front" does not mean the share is on screen. The one exception is a
// person already looking at it: this window focused, and drawing the stage.
//
// On desktop a click on it raises the call's stage (the shell reads the
// kind, openNotificationTarget), where the share is the hero.

export const SCREEN_SHARE_BANNER_KIND = "screen_share";

export function announceScreenShare(opts: {
  roomKey: string;
  identity: string;
  name?: string;
  trackSid: string;
}): void {
  if (watchingStage()) return;
  const members = teamMembersOf(useInboxStore.getState());
  const member = members.find((m: any) => String(m?._id) === opts.identity);
  const who = firstName(memberDisplayName(member, opts.name || "Someone"));
  void notifyNative(`${who} is sharing their screen`, "Open the call to watch", {
    key: `share:${opts.roomKey}:${opts.trackSid}`,
    kind: SCREEN_SHARE_BANNER_KIND,
    force: true,
  });
}

function watchingStage(): boolean {
  if (typeof document === "undefined" || !document.hasFocus()) return false;
  // The float hides toasts; any other shape of the voice window is its stage.
  if (isCallPanelWindow()) return !toastsHiddenHere();
  return getCallStageOpen();
}
