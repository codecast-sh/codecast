// A priority row's rank column on the phone's list, drawn over host stand-ins
// for React Native: an active one's rank in the filled disc, an evaluating
// one's empty ring in its place (web PriorityBlock Rank), nothing for the rest.
// Run: cd packages/mobile && bun test --isolate components/priorities/RankColumn.test.tsx
import { beforeAll, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), Text: host('Text'),
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
}));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({ CHROME_FONT_CAP: 1.2, themedStyles: (build: (t: unknown) => unknown) => build(palette), useTheme: () => palette }));
mock.module('@/lib/solColor', () => ({ mixColor: (a: string, pct: number, b: string) => `mix(${a},${pct},${b})` }));

let TestRenderer: typeof import('react-test-renderer');
let col: typeof import('./RankColumn');

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  col = await import('./RankColumn');
});

function render(row: { short_id: string; status: string; rank: number | null }) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<col.RankColumn row={row as any} />); });
  return r.root;
}
const byId = (root: import('react-test-renderer').ReactTestInstance, id: string) => root.findAll((n) => n.props.testID === id && typeof n.type === 'string');

test('an active priority shows its rank in the filled disc, and no ring', () => {
  const root = render({ short_id: 'pri-1', status: 'active', rank: 3 });
  const [disc] = byId(root, 'priorities-rank-pri-1');
  expect(disc.findByType('Text' as any).props.children).toBe(3);
  expect(disc.props.style.backgroundColor).toBe('mix(color:cyan,70,color:text)');
  expect(byId(root, 'priorities-evaluating-ring-pri-1')).toHaveLength(0);
});

test("an evaluating priority wears the rank's disc as an empty ring in the rank's cyan, with no number", () => {
  const root = render({ short_id: 'pri-2', status: 'evaluating', rank: null });
  const [ring] = byId(root, 'priorities-evaluating-ring-pri-2');
  expect(ring.props.style).toMatchObject({ borderWidth: 1.5, borderColor: 'mix(color:cyan,70,color:text)' });
  expect(ring.props.style.backgroundColor).toBeUndefined();
  expect(ring.findAllByType('Text' as any)).toHaveLength(0);
  expect(byId(root, 'priorities-rank-pri-2')).toHaveLength(0);
});

test('a sleeping or done priority leaves the column empty', () => {
  for (const status of ['sleeping', 'done']) {
    const root = render({ short_id: 'pri-3', status, rank: null });
    expect(byId(root, 'priorities-rank-pri-3')).toHaveLength(0);
    expect(byId(root, 'priorities-evaluating-ring-pri-3')).toHaveLength(0);
  }
});
