// The pure side of the phone's "Since you looked" tile (components/session/RecapTile),
// kept free of React Native so it is tested without mocks. What the tile shows
// and when is the web's own rule (web/lib/recapTileView, recapSetting): this
// holds only what the phone words and wires differently.
import type { QueueItem } from '@codecast/web/lib/decisionQueue';
import { messageTime } from '@codecast/web/lib/recapTileView';
import { RECAP_MIN_OPTIONS, type RecapMode, type RecapPrefs, type RecapSessionChoice } from '@codecast/web/lib/recapSetting';

/** What a waiting item offers: a `cast decide` row is answered by the decision card
 *  itself, in place (its real options, Own words, Dismiss); a question or permission
 *  prompt the session is parked on is answered in the transcript, where the tile takes the reader. */
export type WaitingAction = { kind: 'decision'; decisionId: string } | { kind: 'prompt' };

export function waitingAction(item: Pick<QueueItem, 'source' | 'decisionId'>): WaitingAction {
  return item.source === 'decide' && item.decisionId ? { kind: 'decision', decisionId: item.decisionId } : { kind: 'prompt' };
}

/** The message the open prompt sits in, when the loaded window holds it; undefined sends the reader to the end of the transcript, where a session parked on a prompt has it. */
export function promptMessageId(messages: ReadonlyArray<{ _id: string; tool_calls?: ReadonlyArray<{ id?: string }> }>, toolUseId: string | undefined): string | undefined {
  if (!toolUseId) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].tool_calls?.some((tc) => tc.id === toolUseId)) return messages[i]._id;
  }
  return undefined;
}

/** A chip's label: the time its message was written, in the device's own locale. `now` comes from a hook. */
export const recapChipLabel = (at: number, now: number): string => messageTime(at, undefined, now);

const SESSION_CHOICE_LABELS: Record<RecapSessionChoice, string> = {
  default: 'Use my default',
  always: 'Always for this session',
  off: 'Off for this session',
};
export const RECAP_SESSION_CHOICES: ReadonlyArray<{ value: RecapSessionChoice; label: string }> =
  (['default', 'always', 'off'] as const).map((value) => ({ value, label: SESSION_CHOICE_LABELS[value] }));

/** What the session menu's row says now: the session's own choice, or what the default does. */
export function recapSessionValue(prefs: RecapPrefs): string {
  if (prefs.session !== 'default') return prefs.session === 'always' ? 'Always' : 'Off';
  return `Default: ${recapDefaultLabel(prefs.mode, prefs.min)}`;
}

/** The person's default in a few words. */
export function recapDefaultLabel(mode: RecapMode, min: number): string {
  return mode === 'always' ? 'Always' : mode === 'off' ? 'Off' : `From ${min} new`;
}

/** The choices of the default's menu: always, from N new for each count the settings offer (and the person's own, if it is another), off. */
export function recapDefaultChoices(mode: RecapMode, min: number): Array<{ label: string; mode: RecapMode; min?: number; selected: boolean }> {
  const counts = [...new Set<number>([...RECAP_MIN_OPTIONS, min])].sort((a, b) => a - b);
  return [
    { label: 'Always', mode: 'always', selected: mode === 'always' },
    ...counts.map((n) => ({ label: `From ${n} new`, mode: 'min' as const, min: n, selected: mode === 'min' && min === n })),
    { label: 'Off', mode: 'off', selected: mode === 'off' },
  ];
}
