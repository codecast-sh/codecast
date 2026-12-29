import { useMemo } from "react";
import type { WorkState } from "@codecast/shared/contracts";
import { firstLook, userRowsSig, type FirstLook } from "../lib/overviewFirstLook";
import { declaredOfWorkState, threadStateView } from "../lib/threadState";
import { useInboxStore } from "../store/inboxStore";
import { useCoarseNow } from "./useCoarseNow";

const NONE: FirstLook = { asks: [], between: 0 };

/** What the store already knows of a session with no overview yet: its pinned line and what people asked. Costs nothing once `on` is false. */
export function useOverviewFirstLook(conversationId: string, on: boolean, workState: WorkState | null): FirstLook & { line: string } {
  const now = useCoarseNow(60_000);
  const line = useInboxStore((s) => {
    const row = on ? ((s.sessions[conversationId] ?? s.conversations[conversationId]) as any) : null;
    return row ? threadStateView(row, row.message_count ?? 0, now, workState && declaredOfWorkState(workState))?.cardLine ?? "" : "";
  });
  const launched = useInboxStore((s) => {
    const row = on ? ((s.sessions[conversationId] ?? s.conversations[conversationId]) as any) : null;
    return !!(row?.parent_conversation_id || row?.is_subagent || row?.spawned_by_conversation_id);
  });
  const cached = useInboxStore((s) => (on ? s.userMessages[conversationId] : undefined));
  const loaded = useInboxStore((s) => (on ? userRowsSig(s.messages[conversationId] as any) : ""));
  const look = useMemo(() => (on ? firstLook(cached, (useInboxStore.getState().messages[conversationId] ?? []) as any, launched) : NONE), [on, conversationId, cached, loaded, launched]);
  return { ...look, line };
}
