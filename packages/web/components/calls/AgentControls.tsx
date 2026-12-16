"use client";

import { useMemo } from "react";
import { UserMinus, Volume2, VolumeX } from "lucide-react";
import { agentFaceConversationId } from "@codecast/shared/contracts";
import { useAgentControls, useAgentMuted, useRoomAgents, type RoomAgent } from "../../hooks/useRoomAgents";
import { sayRefusal } from "../../lib/calls/sayRefusal";
import { OWN_ROUTE_HELD, ownRouteHeldFrom } from "../../lib/calls/ownRoute";
import { useInboxStore } from "../../store/inboxStore";
import { firstName } from "./speakers";

// The ways a person stops an agent in the call (cl-240:101-108: the voice
// could not be turned off, the only control was a right click nobody found).
// Mute: one press, for the whole room, undone by the same press; the agent
// keeps hearing the room and working in its session. Remove: it leaves the
// call with its face and voice; adding it back is how it returns. Both sit at
// rest on the agent's own tile and in the stage's control bar.

function useControls(roomKey: string, who: string) {
  const refused = useMemo(() => sayRefusal(`Could not change ${who}`), [who]);
  const held = useInboxStore((st) => ownRouteHeldFrom(st, roomKey));
  return { ...useAgentControls(roomKey, refused), held };
}

/** Mute and Remove on an agent's face tile. Nothing for anyone else. */
export function AgentTileControls({ roomKey, identity, name, small = false }: { roomKey: string; identity: string; name: string; small?: boolean }) {
  const conversationId = agentFaceConversationId(identity);
  const who = firstName(name);
  const { mute, remove, held } = useControls(roomKey, who);
  const { muted, canMute } = useAgentMuted(roomKey, conversationId);
  if (!conversationId) return null;
  const pill = `inline-flex items-center gap-1 rounded-full font-mono text-meta backdrop-blur transition-colors ${small ? "p-1" : "px-2 py-0.5"}`;
  return (
    <span className="inline-flex items-center gap-1" onDoubleClick={(e) => e.stopPropagation()}>
      {canMute && (
        <button
          type="button"
          aria-pressed={muted}
          onClick={(e) => {
            e.stopPropagation();
            mute(conversationId, !muted);
          }}
          className={`${pill} ${muted ? "bg-black/60 text-sol-yellow ring-1 ring-sol-yellow/60 hover:bg-black/75" : "bg-black/45 text-white/85 hover:bg-black/70 hover:text-white"}`}
          title={muted ? `Unmute ${who}: it may speak again` : `Mute ${who}: it stops talking and keeps listening`}
          aria-label={muted ? `Unmute ${who}` : `Mute ${who}`}
        >
          {muted ? <VolumeX className="h-3 w-3" /> : <Volume2 className="h-3 w-3" />}
          {!small && (muted ? "muted" : "mute")}
        </button>
      )}
      <button
        type="button"
        disabled={held === conversationId}
        onClick={(e) => {
          e.stopPropagation();
          remove(conversationId);
        }}
        className={`${pill} bg-black/45 text-white/85 hover:bg-sol-red/80 hover:text-white disabled:pointer-events-none disabled:opacity-40`}
        title={held === conversationId ? OWN_ROUTE_HELD : `Remove ${who} from the call`}
        aria-label={`Remove ${who} from the call`}
      >
        <UserMinus className="h-3 w-3" />
        {!small && "remove"}
      </button>
    </span>
  );
}

/** The agents in the call, in the stage's control bar: each by name with
 *  its Mute and Remove, so an agent with no tile (a voice with no face) is
 *  as easy to stop as one on camera. Nothing when no agent is in the room. */
export function StageAgentControls({ roomKey, routes }: { roomKey: string; routes: Array<{ kind: string; target: string; mode?: string }> | undefined }) {
  const { agents, canMute } = useRoomAgents(roomKey, routes);
  if (agents.length === 0) return null;
  return (
    <>
      <div className="mx-1.5 h-5 w-px bg-sol-text/10" />
      {agents.map((a) => (
        <DockAgent key={a.id} roomKey={roomKey} agent={a} canMute={canMute && a.voiced} />
      ))}
    </>
  );
}

function DockAgent({ roomKey, agent, canMute }: { roomKey: string; agent: RoomAgent; canMute: boolean }) {
  const who = firstName(agent.name);
  const { mute, remove, held } = useControls(roomKey, who);
  return (
    <span
      data-agent-dock={agent.id}
      className={`flex items-center gap-0.5 rounded-full py-0.5 pl-2.5 pr-0.5 font-mono text-meta ring-1 transition-colors ${
        agent.muted ? "bg-sol-yellow/10 text-sol-yellow ring-sol-yellow/30" : "text-sol-text-secondary ring-sol-text/10"
      }`}
    >
      <span className="max-w-[9rem] truncate pr-1">{who}</span>
      {canMute && (
        <button
          type="button"
          aria-pressed={agent.muted}
          onClick={() => mute(agent.id, !agent.muted)}
          className={`rounded-full p-1.5 transition-colors ${agent.muted ? "text-sol-yellow hover:bg-sol-yellow/15" : "text-sol-text-muted hover:bg-sol-text/10 hover:text-sol-text"}`}
          title={agent.muted ? `Unmute ${who}: it may speak again` : `Mute ${who}: it stops talking and keeps listening`}
          aria-label={agent.muted ? `Unmute ${who}` : `Mute ${who}`}
        >
          {agent.muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
        </button>
      )}
      <button
        type="button"
        disabled={held === agent.id}
        onClick={() => remove(agent.id)}
        className="rounded-full p-1.5 text-sol-text-muted transition-colors hover:bg-sol-red/15 hover:text-sol-red disabled:pointer-events-none disabled:opacity-40"
        title={held === agent.id ? OWN_ROUTE_HELD : `Remove ${who} from the call`}
        aria-label={`Remove ${who} from the call`}
      >
        <UserMinus className="h-4 w-4" />
      </button>
    </span>
  );
}
