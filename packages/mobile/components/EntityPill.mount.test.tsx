// A reference in a message (components/EntityPill): it is text of the line it stands in, whatever it names, in that
// line's own face and size with no block behind it; its glyph holds to its first word and its state to its last. A
// change ends in one mark: its track and one glyph.
// Run: cd packages/mobile && bun test --isolate components/EntityPill.mount.test.tsx
import { afterAll, beforeEach, expect, test } from 'bun:test';
import React from 'react';
import { changeAnswer } from '../../web/test-helpers/codeChanges';
import { all, answers, one, reset, set, show, TEAM_ID, words } from './changes/changeScreens.testkit';

const { unstable_TextAncestorContext: InText } = await import('react-native');
const { EntityPill } = await import('./EntityPill');
const NBSP = '\u00a0';
beforeEach(reset);
afterAll(reset);

const style = () => Object.assign({}, ...[one(/.*/)!.props.style].flat(3).filter(Boolean));
const pill = async (shortId: string, inText: boolean) => { await show(<InText.Provider value={inText}><EntityPill shortId={shortId} /></InText.Provider>); };
const outer = async (shortId: string, inText = true) => {
  await pill(shortId, inText);
  return all(/.*/).length ? style() : {};
};

test('every kind takes the face and the size of its line, with no block behind it', async () => {
  set({ tasks: { t1: { _id: 't1', short_id: 'ct-7', title: 'Stops say why' } } });
  answers['codeChanges:get'] = changeAnswer(1, { workspace: `team:${TEAM_ID}`, title: 'Say why it stopped' });
  for (const id of ['ct-7', 'chg-1', 'sd-9']) {
    const s = await outer(id);
    expect([id, s.fontFamily, s.fontSize, s.backgroundColor, s.padding, s.paddingHorizontal]).toEqual([id, undefined, undefined, undefined, undefined, undefined]);
    expect((await outer(id, false)).fontSize).toBe(13);
  }
});

test('its glyph holds to the first word, and nothing follows the last but a change\'s one mark', async () => {
  set({ tasks: { t1: { _id: 't1', short_id: 'ct-7', title: 'Stops say why' } } });
  await pill('ct-7', true);
  expect(words()).toBe(`${NBSP}Stops say why`);
  await reset();
  answers['codeChanges:get'] = changeAnswer(1, { workspace: `team:${TEAM_ID}`, title: 'Say why it stopped', landed_at: 1, landed_sha: 'ddddddd4', deploys: false, reach_read: 'read' });
  await pill('chg-1', true);
  expect(words()).toBe(`${NBSP}Say why it stopped${NBSP}`);
  expect(all('change-track')).toHaveLength(1);
  expect(one(/.*/)!.findAll((n) => (n.type as unknown) === 'WebIcon')).toHaveLength(1);
});
