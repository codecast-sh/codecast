// What a decision can be parked on (shared contracts decisionPark): open tasks and plans from the mention index, with
// the server's search for what the windowed cache lacks, and the viewer's other open decisions from the store. The
// web's Park menu and the phone's park panel both pick from here.
import { useMemo } from "react";
import { parkTargetFinished, type ParkedOn } from "@codecast/shared/contracts/decisionPark";
import { useInboxStore, type SessionDecisionItem } from "../store/inboxStore";
import { buildMentionItems, filterMentionItems, useActiveMentionScope, useMentionServerSearch } from "./useMentionQuery";

/** The thing a park waits on, offered by the picker. */
export type ParkCandidate = ParkedOn & { status?: string };

/** Tasks and plans from the mention index (and the server search for the windowed cache), the viewer's open decisions
 *  from the store; open ones only, never the decision being parked. */
export function useParkCandidates(query: string, selfId: string): ParkCandidate[] {
  const scope = useActiveMentionScope();
  const { items: server } = useMentionServerSearch(query.trim().length >= 2 ? query : null, { teamId: scope.kind === "team" ? scope.teamId : null, types: ["task", "plan"] });
  return useMemo(() => {
    const s = useInboxStore.getState();
    const q = query.trim().toLowerCase();
    const local = filterMentionItems(buildMentionItems(s, scope), q);
    const seen = new Set<string>();
    const out: ParkCandidate[] = [];
    const add = (c: ParkCandidate) => {
      if (seen.has(c.ref) || parkTargetFinished(c.kind, c.status)) return;
      seen.add(c.ref);
      out.push(c);
    };
    for (const m of [...local, ...server]) {
      if ((m.type === "task" || m.type === "plan") && m.shortId) add({ kind: m.type, id: m.id, ref: m.shortId, title: m.label, status: m.status });
    }
    for (const d of Object.values(s.sessionDecisions ?? {}) as SessionDecisionItem[]) {
      if (d.status !== "pending" || !d.short_id || d._id === selfId || d.trial) continue;
      if (q && !d.question.toLowerCase().includes(q) && !d.short_id.includes(q)) continue;
      add({ kind: "decision", id: d._id, ref: d.short_id, title: d.question, status: d.status });
    }
    return out.slice(0, 8);
  }, [query, server, scope, selfId]);
}


/** A picked candidate as the park stores it. */
export const parkedOnOf = (c: ParkCandidate): ParkedOn => ({ kind: c.kind, id: c.id, ref: c.ref, ...(c.title ? { title: c.title.slice(0, 120) } : {}) });
