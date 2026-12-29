import { useCallback, useState } from "react";
import { SwitchReview, type SwitchLedger } from "../components/consequential/ConsequentialSwitch";

type ReviewedPick = { run: () => void; review?: SwitchLedger | null };

/** A pick from a list (lib/paletteSessionPicks), from the command menu or a
 *  session menu: one that carries a review runs only on its confirm, any other
 *  at once. `onDone` follows a pick that ran. Render `dialog` once, outside
 *  whatever closes when focus leaves it. */
export function useReviewedPick(onDone?: () => void) {
  const [asking, setAsking] = useState<ReviewedPick | null>(null);
  const run = useCallback((p: ReviewedPick) => { setAsking(null); p.run(); onDone?.(); }, [onDone]);
  const pick = useCallback((p: ReviewedPick) => { if (p.review) setAsking(p); else run(p); }, [run]);
  const dialog = asking?.review ? <SwitchReview ledger={asking.review} onClose={() => setAsking(null)} onConfirm={() => run(asking)} /> : null;
  return { pick, dialog };
}
