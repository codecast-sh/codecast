"use client";
// What sits above a conversation's composer: the notice of a session that stopped being temporary on its own, then the session's goal.
import { SessionGoalPill } from "../SessionGoalPill";
import { TemporaryNotice } from "./TemporaryNotice";

export function SessionThreadState({ conversationId, sessionTitle, canSteer }: { conversationId: string; sessionTitle: string; canSteer: boolean }) {
  return (
    <>
      <TemporaryNotice conversationId={conversationId} />
      <SessionGoalPill conversationId={conversationId} sessionTitle={sessionTitle} canSteer={canSteer} />
    </>
  );
}
