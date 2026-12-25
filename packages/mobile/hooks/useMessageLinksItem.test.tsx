// The Sharing sheet's "Message links" row: the list is read when the sheet
// opens and never before, and each link opens its message or turns off through
// the store's own action.
import { afterEach, expect, mock, test } from 'bun:test';
import React from 'react';

const CONV = 'k57abcdefghijklmnopqrstuvwxyz012';
let answer: () => Promise<unknown> = async () => [];
let reads = 0;
const client = { query: () => { reads++; return answer(); } };
const convexReal = { ...(await import('convex/react')) };
mock.module('convex/react', () => ({ ...convexReal, useConvex: () => client }));
const { useInboxStore } = await import('@codecast/web/store/inboxStore');
const { usePopups } = await import('@/lib/popups');
const { useMessageLinksItem } = await import('./useMessageLinksItem');

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;
let tree: ReturnType<typeof TestRenderer.create> | null = null;
const opened: string[] = [];
const said: string[] = [];
/** Mounts the hook and returns what the Sharing sheet calls as it opens. */
function mount() {
  let openSharing!: ReturnType<typeof useMessageLinksItem>;
  const Probe = () => { openSharing = useMessageLinksItem(CONV, (id) => opened.push(id), (text) => said.push(text)); return null; };
  act(() => { tree = TestRenderer.create(React.createElement(Probe)); });
  return () => openSharing();
}

const row = (id: string, created_at: number, extra = {}) => ({ _id: id, conversation_id: CONV, message_id: `m-${id}`, messages: 1, preview: `text ${id}`, created_at, ...extra });
const shown = () => (usePopups.getState().queue.at(-1) as any);
const press = (item: { onPress: () => void }) => act(async () => { item.onPress(); });
const pressRow = (label: string) => press(shown().items.find((i: any) => i.label === label));
afterEach(() => {
  act(() => tree?.unmount());
  tree = null;
  reads = opened.length = said.length = 0;
  usePopups.setState({ queue: [] });
  useInboxStore.setState({ messageLinks: {}, pending: {} } as any);
});

test('lists the open links, opens a message, and turns off one or all', async () => {
  answer = async () => [row('a', 1), row('b', 2, { messages: 3, by: 'Ada' }), row('c', 0)];
  const openSharing = mount();
  expect(reads).toBe(0);
  const item = openSharing();
  expect(reads).toBe(1);
  await press(item);
  expect(shown().items.map((i: any) => [i.label, i.detail])).toEqual([['text b', '3 messages · Ada'], ['text a', undefined], ['text c', undefined], ['Turn off all', undefined]]);
  await pressRow('text b');
  await pressRow('Open message');
  expect(opened).toEqual(['m-b']);
  await pressRow('Turn off link');
  await press(item);
  expect(shown().items.map((i: any) => i.label)).toEqual(['text a', 'text c', 'Turn off all']);
  await pressRow('Turn off all');
  await press(item);
  expect(said).toEqual(['No message links']);
  expect(reads).toBe(1);
});

test('says so when there are none, and when the list cannot be read', async () => {
  answer = async () => [];
  const openSharing = mount();
  await press(openSharing());
  answer = async () => { throw new Error('offline'); };
  await press(openSharing());
  expect(said).toEqual(['No message links', "Couldn't load message links"]);
  expect(usePopups.getState().queue).toEqual([]);
});
