import { Suspense } from "react";
import { useOverviewEnabled } from "../../hooks/useOverviewEnabled";
import { lazyNamed } from "../../lib/lazyNamed";

const OverviewDock = lazyNamed(() => import("./OverviewDock"), "OverviewDock");

/** The overview's place at a conversation's edge. A workspace that has it off never loads its code, and its conversations never wait on it to draw. */
export function OverviewEdge(props: { conversationId: string; onJumpToMessage: (messageId: string, at?: number) => void; onWidth: (w: number) => void }) {
  if (!useOverviewEnabled(props.conversationId)) return null;
  return (
    <Suspense fallback={null}>
      {/* Not keyed by session: an open overview keeps its room in the conversation across a switch. */}
      <OverviewDock {...props} />
    </Suspense>
  );
}
