import { expect, test } from 'bun:test';
import { withdrawnNote } from './withdrawnNote';

const replaced_by = { _id: 'k57b', short_id: 'sd-5856', question: 'Ship it with the new title?', status: 'pending' };

test('a withdrawn question asked again opens the new one on its native screen', () => {
  const note = withdrawnNote({ status: 'withdrawn' }, { replaced_by }, 'u1');
  expect(note).toEqual({ text: 'Withdrawn and asked again. A newer question replaced it:', replacement: { label: 'sd-5856: Ship it with the new title?', route: '/decisions/k57b' } });
});

test('an answer pressed after the withdrawal is named, from the detail feed when the row is older', () => {
  const late = { label: 'Approve', user_id: 'u1', at: 1, sent_to_session: true };
  const note = withdrawnNote({ status: 'withdrawn' }, { replaced_by, decision: { late_answer: late } }, 'u1')!;
  expect(note.text).toStartWith('Your answer came after it was withdrawn. "Approve" arrived after');
  expect(note.text).toContain('It still went to the session as a message.');
  expect(note.replacement?.route).toBe('/decisions/k57b');
});

test('a withdrawal with nothing after it keeps the plain words, and other statuses say nothing here', () => {
  expect(withdrawnNote({ status: 'withdrawn' }, null, 'u1')).toEqual({ text: 'Withdrawn before anyone answered it. Nobody needs to answer it now.', replacement: null });
  expect(withdrawnNote({ status: 'answered' }, { replaced_by }, 'u1')).toBeNull();
});
