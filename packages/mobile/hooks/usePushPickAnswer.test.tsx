// A number pressed on a decision's push answers the card it opened, once, and
// only while that is still the card the push showed. Over the real store, so
// what reaches the session is what answerDecision writes.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { decisionPushAnswer } from '@codecast/shared/contracts/decisionPush';

(globalThis as Record<string, unknown>).__DEV__ = false;
const notices: string[] = [];
mock.module('@/lib/undoBar', () => ({ showNotice: (text: string) => void notices.push(text) }));

type Card = Record<string, any>;
const D = 'd'.repeat(32);
const card: Card = { _id: D, short_id: 'sd-1', conversation_id: 'c1', session_id: 's1', status: 'pending', question: 'Ship it?', options: [{ label: 'Ship' }, { label: 'No' }], category: 'approach', created_at: 1, blocking: true };
const pressed = (index: number, from: Card = card) => ({ ...decisionPushAnswer({ ...(from as any), id: 'sd-1' }), index });

let TestRenderer: typeof import('react-test-renderer');
let pick: typeof import('@/lib/pushPick');
let hook: typeof import('./usePushPickAnswer');
let store: any;
let drafts: typeof import('@codecast/web/lib/pendingDraftWrites');
let draftKey: string;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  store = (await import('@codecast/web/store/inboxStore')).useInboxStore;
  drafts = await import('@codecast/web/lib/pendingDraftWrites');
  draftKey = (await import('@codecast/web/lib/decisionQueue')).decisionDraftKey(D);
  pick = await import('@/lib/pushPick');
  hook = await import('./usePushPickAnswer');
  store.getState()._setDispatch(async () => null, { owner: {} });
});

const sent: string[] = [];
const hold = (row: Card | null) => store.setState({ sessionDecisions: row ? { [D]: row } : {} });
const answer = (input: any) => store.getState().answerDecision(D, input);
const picked = () => { const r = store.getState().sessionDecisions[D]; return r?.status === 'answered' ? r.options[r.answer_index].label : null; };
beforeEach(() => {
  notices.length = 0;
  sent.length = 0;
  drafts.cancelDraftWrite(draftKey);
  store.setState({ currentUser: { _id: 'me' }, decisionDetails: {}, drafts: {}, pending: {}, addOptimisticMessage: () => 'm', sendMessage: (_c: string, content: string) => void sent.push(content) });
  hold(card);
  const left = pick.heldPushPick();
  if (left) pick.takePushPick([left.decision_id]);
});

type Props = { fresh?: Card; answerable?: boolean };
function Probe({ fresh, answerable = true }: Props) {
  hook.usePushPickAnswer(fresh as never, D, answerable, answer);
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
  const s = await screen({});
  expect(picked()).toBeNull();
  await s.draw({ fresh: card });
  await s.draw({ fresh: { ...card } });
  expect(picked()).toBe('No');
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain('Decision: No');
  await s.close();
});

test('a press while the card is already open answers it', async () => {
  const s = await screen({ fresh: card });
  await TestRenderer.act(async () => pick.holdPushPick(pressed(0)));
  expect(picked()).toBe('Ship');
  await s.close();
});

test('a card held only as its document is answered from that copy', async () => {
  hold(null);
  store.setState({ decisionDetails: { [D]: { _id: D, decision: card, ladder: [], asked_users: [{ _id: 'me' }] } } });
  pick.holdPushPick(pressed(0));
  const s = await screen({ fresh: card });
  expect(picked()).toBe('Ship');
  await s.close();
});

test('a queue row older than the push is not answered until it catches up', async () => {
  const swapped = { ...card, options: [{ label: 'No' }, { label: 'Ship' }] };
  pick.holdPushPick(pressed(0, swapped));
  const s = await screen({ fresh: swapped });
  expect(picked()).toBeNull();
  expect(sent).toEqual([]);
  await TestRenderer.act(async () => hold(swapped));
  expect(picked()).toBe('No');
  expect(sent[0]).toContain('Decision: No');
  await s.close();
});

test('a card that became another one behind the same push is opened, not answered', async () => {
  const changes: Card[] = [
    { options: [{ label: 'No' }, { label: 'Ship' }] },
    { run: { argv: ['role', 'ls'], state: 'waiting' } },
    { category: 'production' },
    { kind: 'multi' },
    { plan_review: { plan_id: 'p' } },
    { created_at: 2 },
    { status: 'checking' },
  ];
  for (const change of changes) {
    const now = { ...card, ...change };
    hold(now);
    notices.length = 0;
    pick.holdPushPick(pressed(0));
    const s = await screen({ fresh: now });
    expect([change, picked(), notices.length, pick.heldPushPick()]).toEqual([change, null, 1, null]);
    await s.close();
  }
  expect(sent).toEqual([]);
});

test('words typed for the card are kept, the last keystrokes included', async () => {
  for (const field of ['otherText', 'reviseNote', 'note']) {
    store.setState({ drafts: {} });
    notices.length = 0;
    drafts.scheduleDraftWrite(draftKey, () => store.getState().setDraft(draftKey, { [field]: 'use the second one' }));
    pick.holdPushPick(pressed(0));
    const s = await screen({ fresh: card });
    expect(picked()).toBeNull();
    expect(store.getState().drafts[draftKey]?.[field]).toBe('use the second one');
    expect(notices).toHaveLength(1);
    await s.close();
  }
});

test('a Revise waits for its note', async () => {
  const revisable = { ...card, options: [{ label: 'Ship' }, { label: 'Revise' }] };
  hold(revisable);
  pick.holdPushPick(pressed(1, revisable));
  const s = await screen({ fresh: revisable });
  expect(picked()).toBeNull();
  expect(notices).toHaveLength(1);
  await s.close();
});

test('a settled card, another card and a card not theirs are left alone', async () => {
  pick.holdPushPick(pressed(0));
  let s = await screen({ fresh: { ...card, status: 'answered' }, answerable: false });
  expect(pick.heldPushPick()).toBeNull();
  await s.close();
  pick.holdPushPick(pressed(0));
  s = await screen({ fresh: { ...card, _id: 'd2', short_id: 'sd-2' } });
  await s.draw({ fresh: card, answerable: false });
  expect(picked()).toBeNull();
  expect(notices).toEqual([]);
  await s.close();
});

test('a press that waited too long is dropped', async () => {
  pick.holdPushPick(pressed(0), Date.now() - 61_000);
  const s = await screen({ fresh: card });
  expect(picked()).toBeNull();
  await s.close();
});
