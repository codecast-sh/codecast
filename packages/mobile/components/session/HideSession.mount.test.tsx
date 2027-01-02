// Making a session private: its team changes stay with the team, so they are listed before it is hidden, and a session
// with none is hidden at once (docs/architecture/changes.md CH14, rule 14).
// Run: cd packages/mobile && bun test --isolate components/session/HideSession.mount.test.tsx
import { afterAll, beforeEach, expect, test } from 'bun:test';
import React from 'react';
import { changeRow } from '../../../web/test-helpers/codeChanges';
import { SES, WS } from '../changes/changeScreens.fixtures';
import { VIEWER_ID, acted, answers, choose, during, popups, reset, show, spy } from '../changes/changeScreens.testkit';
import { HideSession } from './HideSession';

const done: string[] = [];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hide = async (changes: unknown) => {
  // A read with no answer here is one the backend refuses.
  if (changes !== undefined) answers['codeChanges:forConversation'] = changes;
  spy('setPrivacy');
  await show(<HideSession conversationId={SES} title="Fix the stop" onHidden={() => done.push('hidden')} onClose={() => done.push('closed')} />);
  await during(() => {});
  await wait(100);
  await during(() => {});
};
beforeEach(async () => { done.length = 0; await reset(); });
afterAll(reset);

test('a session with team changes lists the ones that stay before it is hidden', async () => {
  await hide([changeRow(1, { workspace: WS, title: 'Say why it stopped' }), changeRow(2, { workspace: `user:${VIEWER_ID}`, title: 'My own' })]);
  const p = popups.at(-1) as any;
  const said = `${p.title}\n${p.message}`;
  for (const w of ['Hide from the team', 'Fix the stop', 'chg-1 Say why it stopped']) expect(said).toContain(w);
  expect(said).not.toContain('My own');
  expect(acted).toEqual([]);
  await choose('Hide');
  expect(acted).toEqual([['setPrivacy', SES, true]]);
  expect(done).toEqual(['closed', 'hidden']);
});

test('a session with none is hidden at once', async () => {
  await hide([]);
  expect(popups).toEqual([]);
  expect(acted).toEqual([['setPrivacy', SES, true]]);
  expect(done).toEqual(['hidden', 'closed']);
});

test('changes that could not be read are said so, and nothing is hidden before Hide', async () => {
  await hide(undefined);
  const p = popups.at(-1) as any;
  expect(`${p.title}\n${p.message}`).toContain('Its changes, not read yet');
  expect(acted).toEqual([]);
  await choose('Hide');
  expect(acted).toEqual([['setPrivacy', SES, true]]);
  expect(done).toEqual(['closed', 'hidden']);
});

const TO = { teamId: 'k970000000000000000000000000002m', name: 'Acme' };
const move = async (changes: unknown[]) => {
  answers['codeChanges:forConversation'] = changes;
  spy('moveSessionToWorkspace');
  await show(<HideSession conversationId={SES} title="Fix the stop" move={TO} onClose={() => done.push('closed')} />);
  await during(() => {});
  await wait(100);
  await during(() => {});
};

test('a move out of the team names where it goes and lists what the team keeps', async () => {
  await move([changeRow(1, { workspace: WS, title: 'Say why it stopped' }), changeRow(2, { workspace: `team:${TO.teamId}`, title: 'Already there' })]);
  const p = popups.at(-1) as any;
  expect(p.title).toBe('Move to Acme');
  expect(p.message).toContain('chg-1 Say why it stopped');
  expect(p.message).not.toContain('Already there');
  expect(acted).toEqual([]);
  await choose('Move');
  expect(acted).toEqual([['moveSessionToWorkspace', SES, TO.teamId]]);
});

test('a move that leaves nothing behind goes at once', async () => {
  await move([]);
  expect(popups).toEqual([]);
  expect(acted).toEqual([['moveSessionToWorkspace', SES, TO.teamId]]);
});

test("the workspace sheet hands a move out of a team to its review, and makes one out of Personal itself", async () => {
  const { useInboxStore } = await import('@codecast/web/store/inboxStore');
  const { workspaceSheetItems } = await import('../../lib/workspaceSheet');
  const team = WS.slice('team:'.length);
  const teams = useInboxStore.getState().teams;
  useInboxStore.setState({ currentUser: { _id: VIEWER_ID }, teams: [{ _id: team, name: 'Union' }, { _id: TO.teamId, name: 'Acme' }] } as any);
  spy('moveSessionToWorkspace');
  const left: unknown[] = [];
  const pick = async (row: object, name: string) => {
    const [item] = workspaceSheetItems({ _id: SES, user_id: VIEWER_ID, team_id: team, ...row } as any, (s, to) => { left.push([s._id, to.name]); });
    item!.onPress();
    await choose(name);
  };
  await pick({ is_private: false, team_visibility: 'full' }, 'Personal');
  expect([left, acted]).toEqual([[[SES, 'Personal']], []]);
  await pick({ is_private: true, team_visibility: 'private' }, 'Union');
  expect([left.length, acted]).toEqual([1, [['moveSessionToWorkspace', SES, team]]]);
  useInboxStore.setState({ teams });
});
