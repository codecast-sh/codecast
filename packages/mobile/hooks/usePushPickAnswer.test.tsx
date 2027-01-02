// A number pressed on a decision's push answers the card it opened, once, and
// only while the card still asks what the push showed.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { decisionPushAnswer } from '@codecast/shared/contracts';

const notices: string[] = [];
mock.module('@/lib/undoBar', () => ({ showNotice: (text: string) => void notices.push(text) }));

const card = { _id: 'd1', short_id: 'sd-1', status: 'pending', question: 'Ship it?', options: [{ label: 'Ship' }, { label: 'No' }] };
const pressed = (index: number) => ({ ...decisionPushAnswer({ id: 'sd-1', question: card.question, options: card.options }), index });

let TestRenderer: typeof import('react-test-renderer');
let pick: typeof import('@/lib/pushPick');
let hook: typeof import('./usePushPickAnswer');
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  pick = await import('@/lib/pushPick');
  hook = await import('./usePushPickAnswer');
});

const answers: unknown[] = [];
const answer = (input: unknown) => void answers.push(input);
beforeEach(() => {
  answers.length = 0;
  notices.length = 0;
  const left = pick.heldPushPick();
  if (left) pick.takePushPick([left.decision_id]);
});

type Props = { fresh?: typeof card; answerable: boolean };
function Probe({ fresh, answerable }: Props) {
  hook.usePushPickAnswer(fresh, answerable, answer);
  return null;
}
async function screen(first: Props) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<Probe {...first} />); });
  return {
    draw: (props: Props) => TestRenderer.act(async () => { r.update(<Probe {...props} />); }),
    close: () => TestRenderer.act(async () => { r.unmount(); }),
  };
}

test('it waits for the server\'s copy, then answers once', async () => {
  pick.holdPushPick(pressed(1));
  const s = await screen({ answerable: true });
  expect(answers).toEqual([]);
  await s.draw({ fresh: card, answerable: true });
  await s.draw({ fresh: { ...card }, answerable: true });
  expect(answers).toEqual([{ index: 1 }]);
  await s.close();
});

test('a press while the card is already open answers it', async () => {
  const s = await screen({ fresh: card, answerable: true });
  await TestRenderer.act(async () => pick.holdPushPick(pressed(0)));
  expect(answers).toEqual([{ index: 0 }]);
  await s.close();
});

test('a card edited since the push is not answered, and says so', async () => {
  pick.holdPushPick(pressed(0));
  const s = await screen({ fresh: { ...card, options: [{ label: 'No' }, { label: 'Ship' }] }, answerable: true });
  expect(answers).toEqual([]);
  expect(notices).toHaveLength(1);
  // The same press never comes back once the words match again.
  await s.draw({ fresh: card, answerable: true });
  expect(answers).toEqual([]);
  await s.close();
});

test('a settled card, another card and a card not theirs are left alone', async () => {
  pick.holdPushPick(pressed(0));
  let s = await screen({ fresh: { ...card, status: 'answered' }, answerable: false });
  expect(pick.heldPushPick()).toBeNull();
  await s.close();
  pick.holdPushPick(pressed(0));
  s = await screen({ fresh: { ...card, _id: 'd2', short_id: 'sd-2' }, answerable: true });
  await s.draw({ fresh: card, answerable: false });
  expect(answers).toEqual([]);
  expect(notices).toEqual([]);
  await s.close();
});

test('a press that waited too long is dropped', async () => {
  pick.holdPushPick(pressed(0), Date.now() - 61_000);
  const s = await screen({ fresh: card, answerable: true });
  expect(answers).toEqual([]);
  await s.close();
});
