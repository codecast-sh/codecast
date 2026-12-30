import { useCallback, useState } from "react";
import { HideFromTeamReview } from "../components/HideFromTeamReview";
import { SwitchReview, type SwitchLedger } from "../components/consequential/ConsequentialSwitch";
import type { WorkspaceMove } from "./useTeamShareActions";

/** A move that takes a session from a team, which keeps the changes the two made (docs/architecture/changes.md CH14). */
export type LeavingTeam = { conversationId: string; move: WorkspaceMove };
type ReviewedPick = { run: () => void; review?: SwitchLedger | null; leaves?: LeavingTeam };

/** A pick from a list (lib/paletteSessionPicks), from the command menu or a
 *  session menu: one that carries a review runs only on its confirm, one that
 *  leaves changes with a team lists them first, any other runs at once.
 *  `onDone` follows a pick that ran. Render `dialog` once, outside whatever
 *  closes when focus leaves it. */
export function useReviewedPick(onDone?: () => void) {
  const [asking, setAsking] = useState<ReviewedPick | null>(null);
  const run = useCallback((p: ReviewedPick) => { setAsking(null); p.run(); onDone?.(); }, [onDone]);
  const pick = useCallback((p: ReviewedPick) => { if (p.review || p.leaves) setAsking(p); else run(p); }, [run]);
  const dialog = asking?.leaves
    ? <HideFromTeamReview {...asking.leaves} gains={asking.review} act={() => run(asking)} onClose={() => setAsking(null)} />
    : asking?.review ? <SwitchReview ledger={asking.review} onClose={() => setAsking(null)} onConfirm={() => run(asking)} /> : null;
  return { pick, dialog };
}
