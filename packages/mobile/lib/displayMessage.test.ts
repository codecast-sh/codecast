import { expect, test } from 'bun:test';
import { isHiddenStubMessage } from '@codecast/web/components/conversation/classify';
import { displayMessage } from './displayMessage';

const say = (content: string, over = {}) => ({ role: 'assistant', content, ...over });

test('a pass beside a question or a picture loses its token and keeps the rest', () => {
  for (const over of [{ tool_calls: [{ id: 't1', name: 'AskUserQuestion', input: '{}' }] }, { images: [{ media_type: 'image/png' }] }]) {
    const shown = displayMessage(say('[pass]', over));
    expect(shown).toEqual(say('', over));
    expect(isHiddenStubMessage(shown)).toBe(false);
  }
});

test('a pass alone is still hidden, and other words are untouched', () => {
  expect(isHiddenStubMessage(displayMessage(say('[pass]')))).toBe(true);
  expect(displayMessage(say('It costs $40.')).content).toBe('It costs $40.');
  expect(displayMessage({ role: 'user', content: '[pass]' }).content).toBe('[pass]');
});
