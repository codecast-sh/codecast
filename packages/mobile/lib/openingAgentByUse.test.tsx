// A shared photo with the assistant as default opens on the local agent the
// person runs most, over the real pin rules and usage order.
import { expect, test } from 'bun:test';
import React from 'react';
import TestRenderer from 'react-test-renderer';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { useAgentsByUse, usePinnedPickerOptions } from '@codecast/web/hooks/usePinnedAgents';
import { openingAgent } from './compose';

test('the most used local agent, not the first in registry order', () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  useInboxStore.setState({
    sessions: Object.fromEntries(['codex', 'codex', 'claude_code'].map((agent_type, i) => [`s${i}`, { _id: `s${i}`, agent_type }])),
  } as never);
  let opened: string | null = null;
  function Probe() {
    opened = openingAgent('codecast', useAgentsByUse(usePinnedPickerOptions('codecast')), true);
    return null;
  }
  TestRenderer.act(() => { TestRenderer.create(<Probe />); });
  expect(opened).toBe('codex');
});
