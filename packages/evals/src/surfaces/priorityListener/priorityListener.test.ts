import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { listenerRequest } from '../../../../convex/convex/lib/priorityListener';
import type { ReplayResult, SurfaceRequest } from '../../surface';
import impl, { inputOf, type PriorityListenerLabel, type PriorityListenerSnap } from './index';

const fixture = (name: string) => JSON.parse(readFileSync(join(import.meta.dir, '../../../fixtures/priority-listener', `${name}.json`), 'utf8')) as { snapshot: PriorityListenerSnap; label: PriorityListenerLabel };
const failed = (name: string, reply: object) => {
  const { snapshot, label } = fixture(name);
  const out = { reply: '', calls: [{ text: JSON.stringify({ route: [], start: [], rank: [], merge: [], ...reply }) }], agents: [] } as unknown as ReplayResult;
  return impl.checks!(snapshot, out, label).filter((c) => c.score === 0).map((c) => c.id);
};
const route = (priority: string, ...lines: string[]) => ({ priority, lines, wake: false });

describe('priority-listener', () => {
  test("posts prod's own request, where each priority stands included", async () => {
    const { snapshot } = fixture('recap-after-a-closed-session');
    const sent: SurfaceRequest[] = [];
    await impl.replay(snapshot, { model: 'm', call: async (r: SurfaceRequest) => (sent.push(r), { text: '{}' }) } as never);
    expect(sent).toEqual([{ ...listenerRequest(inputOf(snapshot)), model: 'm' }]);
    expect(sent[0].prompt).toContain('Where it stands: Tax provider contract signed Monday');
    expect(sent[0].prompt).toContain('Where it stands: Build 41 is in TestFlight; writing the store listing');
    expect(sent[0].prompt).not.toContain('Waiting on the tax provider');
  });

  test('news is routed, a recap is not, and only a new result starts one', () => {
    expect(failed('recap-with-no-session', { route: [route('pri-2', 'cl-9:4')] })).toEqual([]);
    expect(failed('recap-with-no-session', { route: [route('pri-1', 'cl-9:2')] })).toEqual(['routes:pri-2', 'silent:pri-1']);
    expect(failed('new-result', { start: [{ title: 'Partner portal live', lines: ['cl-9:2'] }] })).toEqual([]);
    expect(failed('new-result', {})).toEqual(['starts']);
    expect(failed('done-condition-with-no-session', { route: [route('pri-1', 'cl-9:2')], start: [{ title: 'Reissue invoices', lines: ['cl-9:2'] }] })).toEqual(['starts-none']);
  });
});
