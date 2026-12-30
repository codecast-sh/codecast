"use client";

// Stopping from the header, the Session menu and the palette, not only the
// composer: Stop (the composer's Escape, through the same subagent question)
// while a turn runs, and Done, which also ends an agent Stop does not reach.

import type { ReactNode } from "react";
import { composerAgentStatus, turnIsRunning } from "./useSessionComposerControls";
import { useStopConfirm } from "./useStopConfirm";
import { useDoneFromHeader } from "./useDoneFromHeader";

export function useSessionStopControls(o: {
  conversationId: string | undefined;
  /** The viewer owns the session and its agent process runs on a machine (not a cloud or hosted agent). */
  owner: boolean;
  /** The viewer may send Escape (owner, or an effective owner such as a collaborator). */
  canEscape: boolean;
  active: boolean;
  agentStatus: string | undefined;
  disconnected: boolean;
  isThinking?: boolean;
  isConversationLive?: boolean;
  sendEscape: () => void;
}): { turnRunning: boolean; stopTurn: () => void; canFinish: boolean; requestDone: () => void; dialogs: ReactNode } {
  const status = composerAgentStatus(o.agentStatus, { active: o.active, disconnected: o.disconnected });
  const turnRunning = turnIsRunning({ canEscape: o.canEscape && o.active, hosted: false, agentStatus: status, isThinking: o.isThinking, isConversationLive: o.isConversationLive });
  const canFinish = o.owner && o.active;
  const { confirmStop, stopDialog } = useStopConfirm(o.conversationId);
  const stopTurn = () => confirmStop(o.sendEscape);
  const { requestDone, doneDialog } = useDoneFromHeader(o.conversationId, turnRunning);
  return { turnRunning, stopTurn, canFinish, requestDone, dialogs: <>{stopDialog}{doneDialog}</> };
}
