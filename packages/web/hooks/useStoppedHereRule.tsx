import { useMemo, type ReactNode } from "react";
import type { HandoffInfo } from "../components/OwnersBadge";
import { HandoffMarker } from "../components/conversation/sessionChrome";
import { RecapTile } from "../components/conversation/RecapTile";
import { StoppedHereRule } from "../components/conversation/StoppedHereRule";
import { stoppedHereIndex } from "../lib/stoppedHere";
import { presenceClientId } from "../lib/presenceClientId";
import { useDocumentVisible } from "./useDocumentVisible";
import { useRecapSession } from "./useRecapSession";
import { useStoppedHere } from "./useStoppedHere";
import { useVisitKey } from "./useVisitKey";

/** The stop point and what to draw above each timeline row: `at` is the first
 *  row after the stop (the caller moves it on to the first row that draws),
 *  and `rulesAt(index, drawnAt)` is the stopped-here rule when `index` is that
 *  row, with the "Since you looked" tile under it, followed by the handoff
 *  markers at `index`, or undefined for none of them. */
export function useStoppedHereRule(
  conversationId: string | undefined,
  timeline: readonly { timestamp: number }[],
  hasMoreAbove: boolean,
  handoffsByIndex: ReadonlyMap<number, HandoffInfo[]>,
  meId: string | undefined,
): { at: number; rulesAt: (index: number, drawnAt: number) => ReactNode[] | undefined } {
  const visible = useDocumentVisible();
  const visit = useStoppedHere(conversationId, typeof window === "undefined" ? undefined : presenceClientId(), useVisitKey(visible));
  // The note behind the tile is fed and asked for here, with the session, so a tile row scrolling out of view stops and restarts nothing.
  useRecapSession(conversationId, visit, visible);
  const at = useMemo(() => (visit ? stoppedHereIndex(timeline.map((item) => item.timestamp), visit.until, hasMoreAbove) : -1), [visit, timeline, hasMoreAbove]);
  const rulesAt = (index: number, drawnAt: number) => {
    const marks = handoffsByIndex.get(index)?.map((h) => <HandoffMarker key={`${h.to}:${h.at}`} handoff={h} meId={meId} />);
    return visit && index === drawnAt ? [<StoppedHereRule key="stopped-here" visit={visit} />, <RecapTile key="recap" conversationId={conversationId!} visit={visit} />, ...(marks ?? [])] : marks;
  };
  return { at, rulesAt };
}
