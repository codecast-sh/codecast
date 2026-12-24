// The Sharing sheet's "Message links" row: absent with no link, and each link
// opens its message or turns off through the store's own action.
import { afterEach, expect, mock, test } from 'bun:test';
import React from 'react';

const realSync = { ...(await import('@codecast/web/hooks/useSyncCollection')) };
mock.module('@codecast/web/hooks/useSyncCollection', () => ({ ...realSync, useSyncCollection: () => ({ ready: true }) }));
const { useInboxStore } = await import('@codecast/web/store/inboxStore');
const { usePopups } = await import('@/lib/popups');
const { useMessageLinksItem } = await import('./useMessageLinksItem');

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;
let tree: ReturnType<typeof TestRenderer.create> | null = null;
/** Mounts the hook and returns a reader of the row it offers now. */
function mount(id: string | undefined, open: (messageId: string) => void) {
  let read!: ReturnType<typeof useMessageLinksItem>;
  const Probe = () => { read = useMessageLinksItem(id, open); return null; };
  act(() => { tree = TestRenderer.create(React.createElement(Probe)); });
  return () => read();
}

const row = (id: string, created_at: number, extra = {}) => ({ _id: id, conversation_id: 'c1', message_id: `m-${id}`, messages: 1, preview: `text ${id}`, created_at, ...extra });
const shown = () => (usePopups.getState().queue.at(-1) as any);
const press = (label: string) => act(() => shown().items.find((i: any) => i.label === label).onPress());
afterEach(() => { act(() => tree?.unmount()); tree = null; usePopups.setState({ queue: [] }); });

test('lists the open links, opens a message, and turns off one or all', async () => {
  useInboxStore.setState({ messageLinks: { a: row('a', 1), b: row('b', 2, { messages: 3, by: 'Ada' }) } } as any);
  const opened: string[] = [];
  const linksRow = mount('c1', (id) => opened.push(id));
  const item = linksRow()!;
  expect([item.label, item.detail]).toEqual(['Message links', '2 open']);
  act(() => item.onPress());
  expect(shown().items.map((i: any) => [i.label, i.detail])).toEqual([['text b', '3 messages · Ada'], ['text a', undefined], ['Turn off all', undefined]]);
  press('text b');
  press('Open message');
  expect(opened).toEqual(['m-b']);
  press('Turn off link');
  expect(Object.keys(useInboxStore.getState().messageLinks)).toEqual(['a']);
  act(() => linksRow()!.onPress());
  expect(shown().items.map((i: any) => i.label)).toEqual(['text a']);
  act(() => useInboxStore.getState().turnOffMessageLinks('c1'));
  expect(linksRow()).toBeNull();
});

test('a session the viewer does not own has no row', () => {
  useInboxStore.setState({ messageLinks: { a: row('a', 1) } } as any);
  expect(mount(undefined, () => {})()).toBeNull();
});
