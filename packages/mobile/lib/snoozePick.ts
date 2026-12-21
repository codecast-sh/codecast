import { snoozeChoices } from '@codecast/shared/contracts/snooze';
// A namespace import, read when pressed: the many tests that mock ./popups with
// only the popups they use still load every screen that offers a snooze.
import * as popups from './popups';
import type { SheetItem } from './popups';

// Every snooze sheet on the phone: the shared presets, then Pick date…, which
// opens the calendar (PopupHost's DateBody) for a day and an optional time.
// The calendar's grid and time chips are worked out here, with no React
// Native, so bun tests them directly.

/** A snooze sheet's rows: each preset's wake time counted from `now`, then Pick date…. */
export function snoozeSheetItems(now: number, onPick: (until: number) => void): SheetItem[] {
  return [
    ...snoozeChoices(now).map((p) => ({ label: p.label, icon: 'clock' as const, onPress: () => onPick(p.until) })),
    { label: 'Pick date…', icon: 'calendar' as const, onPress: () => popups.appPickDate('Snooze until', onPick) },
  ];
}

/** A month as the calendar lays it out: a week a row from Sunday, null for the cells before day 1 and after the last day. */
export function monthCells(year: number, month: number): Array<number | null> {
  const lead = new Date(year, month, 1).getDay();
  const days = new Date(year, month + 1, 0).getDate();
  const cells: Array<number | null> = [...Array<null>(lead).fill(null), ...Array.from({ length: days }, (_, i) => i + 1)];
  while (cells.length % 7) cells.push(null);
  return cells;
}

/** The time chips: every half hour from 6 AM to 11:30 PM, as snoozeAt reads them ("HH:MM") and as a chip says them. */
export const SNOOZE_TIMES: Array<{ value: string; label: string }> = Array.from({ length: 36 }, (_, i) => {
  const h = 6 + Math.floor(i / 2);
  const m = i % 2 ? 30 : 0;
  const hour12 = h % 12 || 12;
  return { value: `${String(h).padStart(2, '0')}:${m ? '30' : '00'}`, label: `${hour12}${m ? ':30' : ''} ${h < 12 ? 'AM' : 'PM'}` };
});
