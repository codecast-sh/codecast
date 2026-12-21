import { beforeEach, describe, expect, test } from 'bun:test';
import { snoozeAt } from '@codecast/shared/contracts/snooze';
import { usePopups } from './popups';
import { monthCells, SNOOZE_TIMES, snoozeSheetItems } from './snoozePick';

beforeEach(() => usePopups.setState({ queue: [], held: false }));

describe('snooze picking', () => {
  test('a sheet lists the presets, then Pick date…, which opens the calendar and hands its pick back', () => {
    const picked: number[] = [];
    const items = snoozeSheetItems(new Date(2026, 11, 13, 10).getTime(), (u) => picked.push(u));
    expect(items.map((i) => i.label)).toEqual(['1 day', '3 days', '1 week', '1 month', 'Pick date…']);
    items[4].onPress();
    const popup = usePopups.getState().queue[0];
    expect(popup.kind).toBe('date');
    if (popup.kind !== 'date') return;
    popup.onPick(123);
    expect(picked).toEqual([123]);
  });

  test('a month starts on its weekday and fills whole weeks', () => {
    const dec = monthCells(2026, 11); // Dec 1 2026 is a Tuesday
    expect(dec.slice(0, 3)).toEqual([null, null, 1]);
    expect(dec.length % 7).toBe(0);
    expect(dec.filter((c) => c != null)).toHaveLength(31);
    expect(monthCells(2026, 1).filter((c) => c != null)).toHaveLength(28);
  });

  test('every time chip is a time snoozeAt reads', () => {
    expect(SNOOZE_TIMES[0]).toEqual({ value: '06:00', label: '6 AM' });
    expect(SNOOZE_TIMES.find((t) => t.value === '12:30')?.label).toBe('12:30 PM');
    expect(SNOOZE_TIMES.at(-1)).toEqual({ value: '23:30', label: '11:30 PM' });
    for (const t of SNOOZE_TIMES) expect(snoozeAt('2026-12-20', t.value)).not.toBeNull();
  });
});
