import { killReviewIn, type StopLossesById } from "../../components/consequential/killReview";
import { killSessionsLedger } from "../../components/consequential/ledgers";
import type { SwitchLedger } from "../../components/consequential/ConsequentialSwitch";
import type { InboxSession } from "../../store/inboxStore";

type BulkRow = { session_id: string; conversation_id?: unknown; conversation_title?: string | null; tmux_session?: string | null };

/** The review "Finish all" shows: what ending every session in the view and
 *  its workers loses (the shared kill review), plus the stale rows the same
 *  press prunes. */
export function bulkFinishLedger(st: Parameters<typeof killReviewIn>[0], rows: readonly BulkRow[], losses: StopLossesById): SwitchLedger {
  const kills = rows.filter((s) => s.conversation_id).map((s) => {
    const id = String(s.conversation_id);
    return st.sessions[id] ?? ({ _id: id, title: s.conversation_title || s.tmux_session || s.session_id.slice(0, 12) } as InboxSession);
  });
  const stale = rows.length - kills.length;
  const pruned = { k: "Pruned", v: `${stale} stale row${stale === 1 ? "" : "s"}` };
  if (kills.length === 0) return { name: `Prune ${pruned.v}`, subject: "No process left to stop", shift: null, figures: [{ value: String(stale), label: "prune" }], rows: [pruned], confirm: `Prune ${stale}`, keep: "Keep them" };
  const base = killReviewIn(st, kills, losses) ?? killSessionsLedger({ total: kills.length, working: [] });
  return stale > 0 ? { ...base, rows: [...base.rows, pruned] } : base;
}
