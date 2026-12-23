import { expect, mock, test } from 'bun:test';
import { notTheMachine } from '../../shared/contracts/__fixtures__/notTheMachine';

mock.module('@/constants/Theme', () => ({ Theme: {} }));
const { rowAsk, statusLabel } = await import('./sessionFormat');

// Both read the wall clock.
const NOW = Date.now();
const SENT = NOW - 5 * 3_600_000 - 30_000;
const waiting = (extra: Record<string, unknown> = {}) => ({
  _id: 'a', status: 'active', agent_type: 'claude_code', message_count: 6, agent_status: 'stopped', last_heartbeat: 0,
  has_pending: true, pending_since: SENT, person_waiting_since: SENT, updated_at: SENT, is_unresponsive: true, ...extra,
}) as never;

test("a person's message its machine has not taken is the row's line, and its one fault", () => {
  expect(rowAsk(waiting(), true).undelivered).toBe('Message not delivered · 5h');
  expect(statusLabel(waiting())).toBeNull();
  expect(rowAsk(waiting(), true, true).undelivered).toBeNull();
});

for (const [why, extra] of notTheMachine(NOW)) test(`the message is not called undelivered when ${why}`, () => {
  expect(rowAsk(waiting(extra), true).undelivered).toBeNull();
});
