import { describe, expect, test } from 'bun:test';
import type { CleanRow } from '@codecast/web/lib/cleanThread';
import { cleanChatMessage } from './cleanChatRows';

const said: CleanRow = { text: 'The badge counts stashed rows.', tools: [], header: true, fromContent: false };
const rows = new Map([['a2', said]]);

describe('cleanChatMessage', () => {
  test("an agent's row draws only what it said, as one object per row", () => {
    const item = { _id: 'a2', role: 'assistant', content: 'working note', thinking: 'hm', tool_calls: [{ id: 't1', name: 'Bash', input: '{}' }] };
    const drawn = cleanChatMessage(item, rows, undefined);
    expect(drawn).toMatchObject({ _id: 'a2', content: 'The badge counts stashed rows.', tool_calls: [] });
    expect(drawn!.thinking).toBeUndefined();
    expect(cleanChatMessage(item, rows, undefined)).toBe(drawn);
    expect(cleanChatMessage({ _id: 'a1', role: 'assistant', content: 'working note' }, rows, undefined)).toBeNull();
  });

  test("the person's message stays as it is; a machine's draws nothing", () => {
    const item = { _id: 'u1', role: 'user', content: 'How is it going?' };
    expect(cleanChatMessage(item, rows, undefined)).toBe(item);
    expect(cleanChatMessage(item, rows, 'scheduled_task')).toBeNull();
  });

  test('a system row stays unless it records the machinery', () => {
    const item = { _id: 's1', role: 'system', content: 'Usage limit reached' };
    expect(cleanChatMessage(item, rows, undefined)).toBe(item);
    expect(cleanChatMessage({ ...item, subtype: 'compact_boundary' }, rows, undefined)).toBeNull();
  });
});
