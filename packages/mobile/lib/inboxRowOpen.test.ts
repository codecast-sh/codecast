import { describe, expect, test } from 'bun:test';
import { rowOpenMessageId } from './inboxRowOpen';

const NOW = 10_000_000;
const AT = NOW - 3_600_000;
const ID = 'conv-1';
const m = (id: string, role: string, timestamp: number, content = 'text') => ({ _id: id, role, timestamp, content });
const messages = [
  m('u0', 'user', AT - 600_000),
  m('ask', 'assistant', AT - 60_000, 'Questions for you: 1. hosts? 2. latency?'),
  m('u2', 'user', AT + 60_000),
  m('a3', 'assistant', AT + 120_000, 'holding until you answer'),
];
const session = {
  _id: ID,
  message_count: messages.length,
  thread_state: 'Parallelism memory tuning\nYou: answer the 2 questions in the thread',
  thread_state_status: 'blocked',
  thread_state_at: AT,
  thread_state_msg_count: 2,
};
const state = (row: object) => ({ sessions: { [ID]: row }, messages: { [ID]: messages } });

describe('the phone inbox row opens a Needs-you thread at its questions', () => {
  test('a blocked state with an ask opens the session screen at the agent message that asked', () => {
    expect(rowOpenMessageId(state(session), ID, NOW)).toBe('ask');
  });

  test('any other row opens the screen as before', () => {
    expect(rowOpenMessageId(state({ ...session, thread_state_status: 'working' }), ID, NOW)).toBeUndefined();
    expect(rowOpenMessageId(state({ ...session, thread_state: 'Parallelism memory tuning' }), ID, NOW)).toBeUndefined();
    expect(rowOpenMessageId(state({ ...session, thread_state_msg_count: null }), ID, NOW)).toBeUndefined();
    expect(rowOpenMessageId({ sessions: {}, messages: {} }, ID, NOW)).toBeUndefined();
  });
});
