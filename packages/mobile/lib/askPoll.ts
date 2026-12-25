// What a tap on an AskUserQuestion option does on the phone. Only a lone
// single-select question answers on the tap; several questions, or any
// multiSelect one, collect picks and send them together from Submit, the
// same rule as the web card (packages/web/components/conversation/blocks).
import { buildPollPayload, pollKeyForOption, type PollQuestion, type PollSelections } from '@codecast/web/lib/pollPayload';

export function pollNeedsSubmit(questions: PollQuestion[]): boolean {
  return questions.length > 1 || questions.some((q) => q.multiSelect);
}

export function pollAllAnswered(questions: PollQuestion[], sels: PollSelections): boolean {
  return questions.every((_, i) => (sels[i]?.length ?? 0) > 0);
}

/** The selections after tapping option `j` of question `qi`, and the payload to send now, if the tap answers the poll. `toolUseId` is the call the card answers. */
export function tapPollOption(questions: PollQuestion[], sels: PollSelections, qi: number, j: number, toolUseId?: string): { sels: PollSelections; send?: string } {
  const q = questions[qi];
  const sel = { key: pollKeyForOption(j, q.isConfirmation), label: q.options[j].label.replace(' (Recommended)', '') };
  if (q.multiSelect) {
    const cur = sels[qi] ?? [];
    const has = cur.some((s) => s.key === sel.key);
    return { sels: { ...sels, [qi]: has ? cur.filter((s) => s.key !== sel.key) : [...cur, sel] } };
  }
  if (pollNeedsSubmit(questions)) return { sels: { ...sels, [qi]: [sel] } };
  const next = { 0: [sel] };
  return { sels: next, send: buildPollPayload(questions, next, toolUseId) };
}
