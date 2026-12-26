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

test("a finished subagent inside its parent's process shows no fault, though its row stores one", () => {
  const quiet = { has_pending: false, pending_since: null, person_waiting_since: null, last_role_is_user: true, agent_status: null, last_heartbeat: null };
  expect(statusLabel(waiting({ ...quiet, session_id: 'agent-ab12', runs_in_parent: true }))).toBeNull();
  expect(statusLabel(waiting({ ...quiet, session_id: '0b6e2c1a-uuid', runs_in_parent: false }))).toBe('unresponsive');
});

test('a working row read long after its last sync shows no fault the server did not store', () => {
  const synced = NOW - 12 * 60_000;
  expect(statusLabel(waiting({ has_pending: false, pending_since: null, person_waiting_since: null, last_role_is_user: true, agent_status: 'working', last_heartbeat: synced, daemon_alive_until: synced + 90_000, updated_at: synced, is_unresponsive: false }))).toBeNull();
});
