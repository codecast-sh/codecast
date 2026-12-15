import { describe, expect, test } from 'bun:test';
import { FOLLOW_START, followStep, shouldSnap, type FollowEvent, type TranscriptFollow } from './transcriptFollow';

const bottom = { offsetY: 920, viewportHeight: 700, contentHeight: 1620 };
const reading = { offsetY: 200, viewportHeight: 700, contentHeight: 1620 };
const run = (events: FollowEvent[], s: TranscriptFollow = FOLLOW_START) => events.reduce(followStep, s);

describe('transcriptFollow', () => {
  test('follows the newest line from the start', () => {
    expect(shouldSnap(true, FOLLOW_START)).toBe(true);
  });

  test('a line arriving while the finger is on the list does not yank it', () => {
    expect(shouldSnap(true, run([{ kind: 'begin' }]))).toBe(false);
  });

  test('a fling released near the bottom does not snap until it settles', () => {
    const s = run([{ kind: 'begin' }, { kind: 'release', metrics: bottom, velocityY: -1.4 }]);
    expect(shouldSnap(true, s)).toBe(false);
    expect(shouldSnap(true, followStep(s, { kind: 'momentumBegin' }))).toBe(false);
    expect(shouldSnap(true, run([{ kind: 'momentumBegin' }, { kind: 'settle', metrics: reading }], s))).toBe(false);
  });

  test('scrolling up to reread stops the follow, scrolling back down resumes it', () => {
    const up = run([{ kind: 'begin' }, { kind: 'release', metrics: reading, velocityY: 0 }]);
    expect(shouldSnap(true, up)).toBe(false);
    const down = run([{ kind: 'begin' }, { kind: 'momentumBegin' }, { kind: 'settle', metrics: bottom }], up);
    expect(shouldSnap(true, down)).toBe(true);
  });

  test('a call that is not live never snaps', () => {
    expect(shouldSnap(false, FOLLOW_START)).toBe(false);
  });
});
