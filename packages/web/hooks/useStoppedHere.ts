import { useState } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useSessionRecapEnabled } from "./useRecapSettings";
import { useWatchEffect } from "./useWatchEffect";
import type { StoppedHere } from "../lib/stoppedHere";

/** Where the person stopped reading this session on any of their devices,
 *  held for the whole visit: read once when the session opens, then the
 *  subscription ends, so the line neither moves while they read nor re-runs
 *  the count on every new message. Opening the session again reads again, and
 *  so does `visitKey` changing (the screen came back after being out of sight:
 *  the visit before it has ended now); the line the person already has stays
 *  until the new answer lands. `clientId` is this client's id in the view log,
 *  so its own open row is not a visit and another device's open one is.
 *  A missing function (a client ahead of the backend) or a failed read draws
 *  no line. The line belongs to the session_recap feature: where the session's
 *  workspace has it off, nothing is asked and nothing is drawn.
 *  Relative imports only: the phone uses this too. */
export function useStoppedHere(sessionId: string | undefined, clientId?: string, visitKey = 0): StoppedHere | null {
  const conversationId = useSessionRecapEnabled(sessionId) ? sessionId : undefined;
  const [held, setHeld] = useState<{ id: string; key: number; value: StoppedHere | null } | null>(null);
  const done = !!conversationId && held?.id === conversationId && held.key === visitKey;
  const { data, error } = useQueryNoThrow(
    api.sessionViews.previousVisitOf,
    conversationId && !done ? { conversation_id: conversationId as any, ...(clientId ? { client_id: clientId } : {}) } : "skip",
  );
  const answer = error ? null : data;
  useWatchEffect(() => {
    if (conversationId && !done && answer !== undefined) setHeld({ id: conversationId, key: visitKey, value: answer });
  }, [conversationId, done, answer, visitKey]);
  return held && held.id === conversationId ? held.value : null;
}
