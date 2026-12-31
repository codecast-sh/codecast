// One decision's row by id, from the viewer's queue or its own read, for a surface that names a card it does not list.
// The phone's bundle reaches this file: relative imports, nothing DOM-only.
import { useInboxStore, type SessionDecisionItem } from "../store/inboxStore";
import { useSyncDecisionDetail } from "./useSyncDecisionDetail";

export function useDecisionRow(id: string | null | undefined): SessionDecisionItem | undefined {
  useSyncDecisionDetail(id ?? undefined);
  return useInboxStore((s) => (id ? s.sessionDecisions[id] ?? (s.decisionDetails[id]?.decision as SessionDecisionItem | undefined) : undefined));
}
