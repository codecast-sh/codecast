import { useCallback, useMemo } from "react";
import { useAction } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useTrackedStore, useInboxStore } from "../store/inboxStore";
import { agentRoomName, findSessionRow } from "../lib/calls/findSessionRow";
import { isAgentMuted } from "../lib/calls/agentMute";
import { identityPrefsNow } from "./useIdentityPrefs";
import { teamHasFeature } from "../lib/teamFeatures";
import { serverErrorText } from "../lib/errorCause";
import { isConvexId } from "@codecast/shared/entities";

/** `voiced`: it has a voice to mute (its avatar is on) and an id the room's mute list can name. */
export type RoomAgent = { id: string; name: string; muted: boolean; voiced: boolean };
type Route = { kind: string; target: string; mode?: string; role?: string; face?: boolean };

const roomOf = (st: any, roomKey: string | null) => (roomKey ? (st.liveRooms ?? []).find((r: any) => r?.room_key === roomKey) : undefined);

/** The routes that seat a speaking agent: live session routes, Scribe left out. */
export const liveAgentRoutes = (routes: Route[] | null | undefined) =>
  (routes ?? []).filter((r) => r.kind === "session" && r.mode === "live" && r.role !== "scribe");

/** Mute is offered only where it silences something (avatar on) and the room's mute list, which names
 *  conversation ids, can name this agent (a route kept by short id with no visible row cannot match it). */
export const agentVoiced = (r: Route, id: string) => r.face !== false && isConvexId(id);

/** Whether this room's team lets anyone in it mute an agent's voice: agent
 *  faces give an agent a voice at all, agent_mute is the switch's own flag. */
export function canMuteAgentsIn(st: any, roomKey: string | null): boolean {
  const teamId = roomOf(st, roomKey)?.team_id;
  return !!teamId && teamHasFeature(st.teams, teamId, "agent_faces") && teamHasFeature(st.teams, teamId, "agent_mute");
}

/**
 * The agents fed live into a room (its live transcript's session routes),
 * each with its room name and whether someone muted it (callRooms, the one
 * home for that flag), and whether muting is offered at all. Scribe is left
 * out: it never speaks, and the thread rail is where it is removed. Shared by
 * the web stage and the phone's call screen.
 */
export function useRoomAgents(roomKey: string | null, routes: Route[] | null | undefined): { agents: RoomAgent[]; canMute: boolean } {
  const live = liveAgentRoutes(routes);
  const s = useTrackedStore([
    (st: any) =>
      live
        .map((r) => {
          const row = findSessionRow(st, r.target);
          return `${row?._id ?? r.target}:${row ? agentRoomName(row, identityPrefsNow()) : ""}`;
        })
        .join("|"),
    (st: any) => (roomKey ? st.callRooms?.[roomKey]?.agents_muted ?? "" : ""),
    (st: any) => canMuteAgentsIn(st, roomKey),
  ]);
  const sig = live.map((r) => `${r.target}:${r.face !== false}`).join("|");
  const muted: string = roomKey ? s.callRooms?.[roomKey]?.agents_muted ?? "" : "";
  const canMute = canMuteAgentsIn(s, roomKey);
  const agents = useMemo(
    () =>
      live.map((r) => {
        const row = findSessionRow(s, r.target);
        const id = String(row?._id ?? r.target);
        const name = row ? agentRoomName(row, identityPrefsNow()).slice(0, 40) : "agent";
        return { id, name, muted: isAgentMuted(muted, id), voiced: agentVoiced(r, id) };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sig stands in for the routes list
    [sig, s, muted],
  );
  return { agents, canMute };
}

/** One agent tile's state, by the conversation its face speaks for. */
export function useAgentMuted(roomKey: string | null, conversationId: string | null): { muted: boolean; canMute: boolean } {
  const s = useTrackedStore([
    (st: any) => (roomKey ? st.callRooms?.[roomKey]?.agents_muted ?? "" : ""),
    (st: any) => canMuteAgentsIn(st, roomKey),
  ]);
  return {
    muted: !!roomKey && !!conversationId && isAgentMuted(s.callRooms?.[roomKey]?.agents_muted, conversationId),
    canMute: canMuteAgentsIn(s, roomKey),
  };
}

/** Mute (one press, reversible, for the whole room) and Remove (the agent
 *  leaves the call with its face and voice: callFace.removeAgent). Either
 *  refusal is said through `onRefused`, in words the surface shows its own way. */
export function useAgentControls(roomKey: string | null, onRefused: (message: string) => void) {
  const removeAgent = useAction(api.callFace.removeAgent);
  const say = (e: unknown) => onRefused(serverErrorText(e));
  const mute = useCallback(
    (conversationId: string, muted: boolean) => {
      if (!roomKey) return;
      void useInboxStore.getState().setCallAgentMuted(roomKey, conversationId, muted).catch(say);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [roomKey, onRefused],
  );
  const remove = useCallback(
    (conversationId: string) => {
      if (!roomKey) return;
      void removeAgent({ room_key: roomKey, conversation_id: conversationId }).catch(say);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [roomKey, removeAgent, onRefused],
  );
  return { mute, remove };
}
