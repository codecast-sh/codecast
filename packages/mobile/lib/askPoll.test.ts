import { describe, expect, test } from 'bun:test';
import { buildPollPayload } from '@codecast/web/lib/pollPayload';
import { pollAllAnswered, tapPollOption } from './askPoll';

const q = (question: string, multiSelect?: boolean) => ({
  question,
  multiSelect,
  options: [{ label: 'A (Recommended)' }, { label: 'B' }, { label: 'C' }],
});

describe('tapPollOption', () => {
  test('a lone single-select question answers on the tap', () => {
    const r = tapPollOption([q('one')], {}, 0, 1);
    expect(JSON.parse(r.send!)).toEqual({ __cc_poll: true, keys: ['2'], display: 'B' });
  });

  test('the answer names the call the card answers, and without one it is as it was', () => {
    expect(JSON.parse(tapPollOption([q('one')], {}, 0, 1, 'toolu_ask').send!)).toEqual({ __cc_poll: true, keys: ['2'], display: 'B', tool_use_id: 'toolu_ask' });
    expect(JSON.parse(buildPollPayload([q('one'), q('two')], { 0: [{ key: '1', label: 'A' }], 1: [{ key: '2', label: 'B' }] }, 'toolu_ask')).tool_use_id).toBe('toolu_ask');
  });

  test('several questions collect picks and send nothing until every one is answered', () => {
    const questions = [q('one'), q('two'), q('three')];
    let sels = tapPollOption(questions, {}, 0, 0);
    expect(sels.send).toBeUndefined();
    expect(pollAllAnswered(questions, sels.sels)).toBe(false);
    sels = tapPollOption(questions, sels.sels, 0, 2); // re-pick replaces
    sels = tapPollOption(questions, sels.sels, 1, 1);
    sels = tapPollOption(questions, sels.sels, 2, 0);
    expect(sels.send).toBeUndefined();
    expect(pollAllAnswered(questions, sels.sels)).toBe(true);
    expect(JSON.parse(buildPollPayload(questions, sels.sels))).toEqual({ __cc_poll: true, keys: ['3', '2', '1', 'Enter'], display: 'C, B, A' });
  });

  test('a multiSelect question toggles options and never sends on the tap', () => {
    const questions = [q('pick some', true)];
    let r = tapPollOption(questions, {}, 0, 0);
    r = tapPollOption(questions, r.sels, 0, 2);
    r = tapPollOption(questions, r.sels, 0, 0); // untoggle
    expect(r.send).toBeUndefined();
    expect(r.sels[0].map((s) => s.label)).toEqual(['C']);
  });
});
