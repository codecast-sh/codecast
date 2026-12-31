// The phone's inbox follows a machine's restart queue the moment it changes: a
// blocked session the machine takes on moves to Working, and back to Needs You
// when the machine drops it, without waiting for the list's coarse clock.
import { expect, test } from 'bun:test';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { settingsDataKey } from '@codecast/web/lib/settingsData';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { useInboxPlacement } from './useInboxPlacement';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const ID = 'jx7blocked0000000000000000000001';
const now = Date.now();
const blocked = {
  _id: ID, session_id: ID, user_id: 'me', is_own: true, agent_type: 'claude_code', message_count: 5,
  started_at: now - 3_600_000, updated_at: now, pending_api_error: true, pending_api_error_kind: 'limit',
};
const queueOf = (ids: string[]) => ({
  settingsData: { [settingsDataKey('accountProfiles', 'me')!]: { value: { devices: [{ waiting_seen_at: now, waiting_for_restart: ids }] } } },
}) as never;

test('a blocked session changes section when only the restart queue changes', async () => {
  useInboxStore.setState({ currentUser: { _id: 'me' }, sessions: { [ID]: blocked } } as never);
  useInboxStore.setState(queueOf([]));
  let placed!: ReturnType<typeof useInboxPlacement>['placed'];
  function List() {
    placed = useInboxPlacement().placed;
    return null;
  }
  const sections = () => ({ needs: placed.needsInput.map((s) => s._id), working: placed.working.map((s) => s._id) });
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => { tree = TestRenderer.create(<List />); });
  expect(sections()).toEqual({ needs: [ID], working: [] });

  await act(async () => { useInboxStore.setState(queueOf([ID])); });
  expect(sections()).toEqual({ needs: [], working: [ID] });

  await act(async () => { useInboxStore.setState(queueOf([])); });
  expect(sections()).toEqual({ needs: [ID], working: [] });
  await act(async () => { tree.unmount(); });
});
