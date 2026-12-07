// A withdrawn question on the phone (ct-106603): the same words as the web
// page (shared withdrawnWords), and the question asked in its place as a tap
// that opens its native screen. Pure, so it is tested without React Native.
import { withdrawnWords, type DecisionReplacement, type LateAnswer } from '@codecast/shared/contracts/withdrawnDecision';

export type WithdrawnNote = { text: string; replacement: { label: string; route: string } | null };

/** What a withdrawn row says, or null for any other status. `late`: the row's late answer, else the detail feed's copy. */
export function withdrawnNote(
  row: { status: string; late_answer?: LateAnswer } | undefined,
  detail: { replaced_by?: DecisionReplacement | null; decision?: { late_answer?: LateAnswer } } | null | undefined,
  meId: string,
): WithdrawnNote | null {
  if (row?.status !== 'withdrawn') return null;
  const late = row.late_answer ?? detail?.decision?.late_answer ?? null;
  const replacement = detail?.replaced_by ?? null;
  const words = withdrawnWords({ replacement, late, mine: !!late && String(late.user_id) === meId });
  return {
    text: `${words.headline}. ${words.detail}`,
    replacement: replacement ? { label: `${replacement.short_id ?? 'New question'}: ${replacement.question}`, route: `/decisions/${replacement._id}` } : null,
  };
}
