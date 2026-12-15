// A Share summary press shares only with the team of the folder and machine
// it was made on (lib/startLinkShare): a later pick of another folder or
// machine drops it, so the create never shares with a team the person did
// not choose.
import { describe, expect, test } from 'bun:test';
import { shareKeyOf, sharesSummary } from './startLinkShare';

describe('Share summary in the new-session sheet', () => {
  const pressed = shareKeyOf('/src/union', 'mac-1');

  test('holds for the folder and machine it was pressed on', () => {
    expect(sharesSummary(pressed, '/src/union', 'mac-1')).toBe(true);
    expect(sharesSummary(pressed, ' /src/union ', 'mac-1')).toBe(true);
  });

  test("a switch to another team's folder drops it; back on the folder it was pressed for, it holds again, shown with Don't share", () => {
    expect(sharesSummary(pressed, '/src/acme', 'mac-1')).toBe(false);
    expect(sharesSummary(pressed, '/src/union', 'mac-1')).toBe(true);
  });

  test('a switch of machine drops it', () => {
    expect(sharesSummary(pressed, '/src/union', 'mac-2')).toBe(false);
    expect(sharesSummary(pressed, '/src/union', null)).toBe(false);
  });

  test('nothing pressed shares nothing', () => {
    expect(sharesSummary(null, '/src/union', 'mac-1')).toBe(false);
  });
});
