// A decision's card before the decision is read: it says what the screen already knows it asks, and never its raw id.
// Run: cd packages/mobile && bun test --isolate components/decisions/DecisionCard.loading.test.tsx
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
// The kit stands in for this card on the change's screen; the real one is what is mounted here.
const real = new URL('./DecisionCard.tsx', import.meta.url).pathname;
const { reading, reset, show, has, words } = await import('../changes/changeScreens.testkit');
// Native parts only a read card draws.
mock.module('@/components/PageEmbed', () => ({ PageEmbed: () => null }));
mock.module('@/components/decisions/DesignStage', () => ({ DesignStage: () => null, DesignHead: () => null, DesignStrip: () => null }));
mock.module('@/components/decisions/QueueMeta', () => ({ QueueChip: () => null, askingSessionLine: () => '' }));
mock.module('@/components/decisions/AnswerControls', () => ({ AnswerControls: () => null, appAnswerLook: () => ({}) }));
mock.module('@/lib/presence', () => ({ confirmPresence: async () => true }));
mock.module('@/hooks/useOpenSessionAfterTalk', () => ({ useOpenSessionAfterTalk: () => () => {} }));
const { DecisionCard } = await import(`${real}?real`);

beforeEach(reset);
afterAll(reset);

const ID = 'd'.repeat(32);
test('while it loads it asks its question, or only waits, and never shows its id', async () => {
  reading.add('sessionDecisions:get');
  await show(<DecisionCard decisionRef={ID} question="Ship the new stop reasons?" />);
  expect([words(), has('decision-loading')]).toEqual(['Ship the new stop reasons?', true]);
  await reset();
  await show(<DecisionCard decisionRef={ID} />);
  expect([words(), has('decision-loading')]).toEqual(['', true]);
});
