// The inbox title while a filter is on: what gives way when the header is
// narrow. The ⊗ and the count never go, the filter's name keeps at least its
// first NAME_FLOOR characters, and the decisions badge beside it gives way
// first (its count alone, then nothing). Widths come from the drawn text, so
// any face and text size reads true. No React Native here, for bun tests.

/** The characters of a filter's name that always show. */
export const NAME_FLOOR = 12;

/** The shortest the name is drawn: its first NAME_FLOOR characters and an ellipsis, or the whole name if shorter. */
export function nameFloor(name: string): string {
  return name.length > NAME_FLOOR ? `${name.slice(0, NAME_FLOOR)}…` : name;
}

/** The name's minimum width: its floor, unless the count and ⊗ beside it
 *  (`title` less `name`, the natural widths) would then leave `room`: they
 *  never go, so in the narrowest header the name gives up the difference. */
export function nameMinWidth(room: number, title: number, name: number, floor: number): number {
  return Math.max(0, Math.min(floor, room - (title - name)));
}

export type BadgeFit = 'full' | 'count' | 'none';

/** How the decisions badge fits beside a title whose natural width is
 *  `title`, in `room` points, `gap` apart: whole, as its count alone, or not
 *  at all, so the name is never cut while the badge still shows. */
export function badgeFit(room: number, title: number, badge: { full: number; count: number }, gap: number): BadgeFit {
  if (room >= title + gap + badge.full) return 'full';
  if (room >= title + gap + badge.count) return 'count';
  return 'none';
}
