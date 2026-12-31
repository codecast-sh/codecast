import { afterEach, beforeAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import React from 'react';
import { buildCleanThread } from '@codecast/web/lib/cleanThread';
import { classifyUserRows } from '@codecast/web/lib/userRowKinds';
import { cleanChatMessage } from './cleanChatRows';
import { LOOKING_BACK_PX, useFillCleanChat } from './useFillCleanChat';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let TestRenderer: typeof import('react-test-renderer');
beforeAll(async () => { TestRenderer = await import('react-test-renderer'); });

const PAGE = 200;
const VIEWPORT = 800;
const ROW = 300;
type Msg = { _id: string; role: 'user' | 'assistant'; timestamp: number; content: string; tool_calls?: any[]; tool_results?: any[] };

// One exchange: what the person asked, what the agent said, then `steps` tool calls and their results.
function exchange(n: number, steps: number): Msg[] {
  const at = n * 100_000;
  const call = (id: string, command: string) => [{ id, name: 'Bash', input: JSON.stringify({ command }) }];
  const rows: Msg[] = [
    { _id: `u${n}`, role: 'user', timestamp: at, content: `Request ${n}` },
    { _id: `s${n}`, role: 'assistant', timestamp: at + 1, content: '', tool_calls: call(`say${n}`, `cast say "Answer ${n}."`) },
  ];
  for (let i = 0; i < steps; i++) {
    rows.push({ _id: `t${n}-${i}`, role: 'assistant', timestamp: at + 2 + i * 2, content: '', tool_calls: call(`c${n}-${i}`, 'ls') });
    rows.push({ _id: `r${n}-${i}`, role: 'user', timestamp: at + 3 + i * 2, content: '', tool_results: [{ tool_use_id: `c${n}-${i}`, content: 'ok' }] });
  }
  return rows;
}

// What a clean chat draws of the loaded rows, through the helpers the screen uses.
function drawn(loaded: Msg[]): string[] {
  const timeline = loaded.map((data) => ({ type: 'message' as const, data: data as any, timestamp: data.timestamp }));
  const kinds = classifyUserRows(timeline, loaded as any, { agentType: 'claude_code', hasMoreAbove: true } as any);
  const { rows } = buildCleanThread({ timeline, userKindOf: (id) => kinds.get(id)?.kind, resultOf: () => undefined });
  return loaded.filter((m) => !m.tool_results && cleanChatMessage(m, rows, kinds.get(m._id)?.kind)).map((m) => m._id);
}

let renderer: import('react-test-renderer').ReactTestRenderer | undefined;
afterEach(async () => { await TestRenderer.act(async () => renderer?.unmount()); renderer = undefined; });

// A phone screen over `all`: a list as tall as the rows it draws, and pages that take a moment to land.
async function open(all: Msg[], { on = true, fails = false } = {}) {
  const seen = { pages: 0, overlapping: 0, loaded: [] as Msg[] };
  function Screen() {
    const [count, setCount] = React.useState(PAGE);
    const [loadingOlder, setLoading] = React.useState(false);
    const [olderFailed, setFailed] = React.useState(false);
    const loaded = all.slice(-count);
    seen.loaded = loaded;
    const fill = useFillCleanChat({
      on, loadingOlder, olderFailed, loadingNewer: false, hasMoreAbove: count < all.length, oldestId: loaded[0]?._id,
      load: () => {
        if (loadingOlder) seen.overlapping++;
        seen.pages++;
        setLoading(true);
        setTimeout(() => { if (fails) setFailed(true); else setCount((c) => c + PAGE); setLoading(false); }, 20);
      },
    });
    const height = drawn(loaded).length * ROW;
    React.useLayoutEffect(() => { fill.onViewportHeight(VIEWPORT); }, []);
    // As the list does: the height is reported only when it changes.
    React.useLayoutEffect(() => { fill.onContentHeight(height); }, [height]);
    return null;
  }
  await TestRenderer.act(async () => { renderer = TestRenderer.create(<Screen />); });
  for (let quiet = 0, last = -1; quiet < 2; quiet = seen.pages === last ? quiet + 1 : 0, last = seen.pages) {
    await TestRenderer.act(async () => { await new Promise((r) => setTimeout(r, 450)); });
  }
  return seen;
}

test('a first page that draws nothing loads older ones, one at a time, until the list can scroll', async () => {
  const all = Array.from({ length: 12 }, (_, n) => exchange(n, 110)).flat();
  expect(drawn(all.slice(-PAGE))).toEqual([]);
  const seen = await open(all);
  expect(drawn(seen.loaded).length * ROW).toBeGreaterThan(VIEWPORT + LOOKING_BACK_PX);
  // It stops there: the page before the last had not filled it, and the thread goes on above.
  expect(drawn(seen.loaded.slice(PAGE)).length * ROW).toBeLessThanOrEqual(VIEWPORT + LOOKING_BACK_PX);
  expect(seen.loaded.length).toBeLessThan(all.length);
  expect(seen.overlapping).toBe(0);
}, 60_000);

test('a short thread loads to its start and stops', async () => {
  const seen = await open(exchange(0, 110));
  expect(drawn(seen.loaded)).toEqual(['u0', 's0']);
  expect(seen.pages).toBe(1);
}, 60_000);

test('a failed page waits for the reader, and the whole transcript never fills itself', async () => {
  const all = Array.from({ length: 4 }, (_, n) => exchange(n, 110)).flat();
  expect((await open(all, { fails: true })).pages).toBe(1);
  await TestRenderer.act(async () => renderer!.unmount());
  expect((await open(all, { on: false })).pages).toBe(0);
}, 60_000);

test('the session screen feeds it the heights of its list', () => {
  const screen = readFileSync(new URL('../app/session/[id].tsx', import.meta.url), 'utf8');
  expect(screen).toContain('onViewportHeight(e.nativeEvent.layout.height)');
  expect(screen).toContain('onContentHeight(h)');
});
