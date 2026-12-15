// Whether a live transcript keeps up with the newest line. The list follows
// while the reader sits at the bottom; their own scrolling stops it and
// scrolling back down resumes it. The list never moves while their finger or
// a fling is on it: a line arriving mid-scroll used to yank the list back to
// the bottom, and the snaps fighting the reader made a live call unreadable.

export type TranscriptFollow = { atEnd: boolean; touching: boolean };

export type ScrollMetrics = { offsetY: number; viewportHeight: number; contentHeight: number };

export type FollowEvent =
  | { kind: 'begin' }
  | { kind: 'release'; metrics: ScrollMetrics; velocityY: number }
  | { kind: 'momentumBegin' }
  | { kind: 'settle'; metrics: ScrollMetrics };

/** How close to the bottom still counts as reading the newest line. */
const END_SLOP = 80;
/** A release faster than this flings on, so the settle decides, not the release. */
const FLING_VELOCITY = 0.05;

export const FOLLOW_START: TranscriptFollow = { atEnd: true, touching: false };

export function atBottom(m: ScrollMetrics): boolean {
  return m.offsetY + m.viewportHeight >= m.contentHeight - END_SLOP;
}

export function followStep(s: TranscriptFollow, e: FollowEvent): TranscriptFollow {
  switch (e.kind) {
    case 'begin':
    case 'momentumBegin':
      return { ...s, touching: true };
    case 'release':
      return Math.abs(e.velocityY) > FLING_VELOCITY ? s : { atEnd: atBottom(e.metrics), touching: false };
    case 'settle':
      return { atEnd: atBottom(e.metrics), touching: false };
  }
}

/** Snap to the newest line only when the reader is at the bottom and hands off. */
export function shouldSnap(live: boolean, s: TranscriptFollow): boolean {
  return live && s.atEnd && !s.touching;
}

export function metricsOf(e: { nativeEvent: { contentOffset: { y: number }; layoutMeasurement: { height: number }; contentSize: { height: number } } }): ScrollMetrics {
  const n = e.nativeEvent;
  return { offsetY: n.contentOffset.y, viewportHeight: n.layoutMeasurement.height, contentHeight: n.contentSize.height };
}
