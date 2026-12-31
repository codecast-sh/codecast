// Opening a room opens its workspace. A chat link (the desktop app's
// codecast:// link, a notification, a teammate's paste) can name a room in a
// team other than the active one, and everything around the room (its roster,
// the sidebar, the composer's @ list) reads the active workspace.
//
// Once per ARRIVAL: the room or message in the address changed, or the reader
// came back to this tab. A switch the reader makes while the room is open is
// not an arrival, so it is never undone; the page then offers the way back.
import { useRef } from "react";
import { useInboxStore } from "../store/inboxStore";
import { activeTeamIdOf } from "../lib/activeTeam";
import { useSwitchWorkspace } from "./useSwitchWorkspace";
import { useTabActive, useWindowPresent } from "./usePagePresence";
import { useWatchEffect } from "./useWatchEffect";

/** `arrival` names the address (the room, and the message a link points at);
 *  undefined when it names no room of a team. */
export function useEnterChannelWorkspace(channelId: string | undefined, arrival: string | undefined): void {
  const switchWorkspace = useSwitchWorkspace();
  const tabActive = useTabActive();
  // A window reloading in the background must not move the workspace under
  // the window the reader is in: it waits until they come to it.
  const windowPresent = useWindowPresent();
  // The room's team, once this window knows the room, the active workspace
  // and that the viewer is in that team. A room in a team they are not in is
  // left to the page.
  const teamId = useInboxStore((s) => {
    const team = channelId && s.clientStateInitialized ? s.chatChannels[channelId]?.team_id : undefined;
    return team && s.teams?.some((t: any) => String(t?._id) === String(team)) ? String(team) : undefined;
  });
  const enteredRef = useRef<string | undefined>(undefined);
  useWatchEffect(() => {
    if (!tabActive) {
      enteredRef.current = undefined;
      return;
    }
    if (!arrival || !teamId || !windowPresent || enteredRef.current === arrival) return;
    enteredRef.current = arrival;
    if (activeTeamIdOf(useInboxStore.getState()) !== teamId) void switchWorkspace(teamId);
  }, [tabActive, windowPresent, arrival, teamId, switchWorkspace]);
}
