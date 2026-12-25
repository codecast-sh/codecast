// The reply menu's Read aloud row: absent until the person turns it on, for a
// message with nothing to say, and where this binary cannot play a clip; Stop
// while that message is the one playing.
import { beforeEach, expect, mock, test } from 'bun:test';

let currentUser: Record<string, unknown> | null = { _id: 'u' };
let messages: Record<string, unknown[]> = {};
let available = true;
const aliases: Record<string, string> = {};
let state = { messageId: null as string | null, phase: 'idle' };
const started: unknown[] = [];
let stops = 0;
const alerts: string[] = [];
mock.module('@codecast/web/store/inboxStore', () => ({ useInboxStore: { getState: () => ({ currentUser, messages, resolveLiveSessionId: (id: string) => aliases[id] ?? id }) } }));
mock.module('./available', () => ({ readAloudAvailable: () => available }));
mock.module('./player', () => ({
  readAloudState: () => state,
  startReadAloud: (r: unknown) => (started.push(r), null),
  stopReadAloud: () => void stops++,
}));
mock.module('../popups', () => ({ appAlert: (t: string) => void alerts.push(t) }));

const { readAloudSheetItem } = await import('./sheetItem');
const args = { conversationId: 'c', messageId: 'm', content: 'All done. See [docs](https://example.com/a/b/c).' };

beforeEach(() => {
  currentUser = { _id: 'u', read_aloud: 'on' };
  available = true;
  state = { messageId: null, phase: 'idle' };
  started.length = 0;
  messages = {};
  stops = 0;
  alerts.length = 0;
  for (const k of Object.keys(aliases)) delete aliases[k];
});

test('off by default: no row', () => {
  currentUser = { _id: 'u' };
  expect(readAloudSheetItem(args)).toBeNull();
  currentUser = null;
  expect(readAloudSheetItem(args)).toBeNull();
});

test('on: a row that reads the message from its words', () => {
  const item = readAloudSheetItem(args)!;
  expect(item.label).toBe('Read aloud');
  item.onPress();
  expect(started).toMatchObject([{ conversationId: 'c', messageId: 'm', text: 'All done. See docs.' }]);
});

test('nothing to say, no conversation, or no player: no row', () => {
  expect(readAloudSheetItem({ ...args, content: '```\ncode\n```' })).toBeNull();
  expect(readAloudSheetItem({ ...args, content: undefined })).toBeNull();
  expect(readAloudSheetItem({ ...args, conversationId: undefined })).toBeNull();
  available = false;
  expect(readAloudSheetItem(args)).toBeNull();
});

test('while this message plays the row is Stop', () => {
  state = { messageId: 'm', phase: 'playing' };
  const item = readAloudSheetItem(args)!;
  expect(item.label).toBe('Stop reading');
  // The popup that holds it leaves the voice going (the Stop is in reach there).
  expect(item.stopsReading).toBe(true);
  item.onPress();
  expect(stops).toBe(1);
  state = { messageId: 'other', phase: 'playing' };
  expect(readAloudSheetItem(args)?.label).toBe('Read aloud');
});

test('the read asks the store whether the message went on growing, or was replaced', () => {
  readAloudSheetItem(args)!.onPress();
  const drift = (started[0] as { drift: () => string | null }).drift;
  // Not in the store (a message outside it): what the press saw is what there is.
  expect(drift()).toBeNull();
  messages = { c: [{ _id: 'm', content: 'All done. See [docs](https://example.com/a/b/c). And one more thing.' }] };
  expect(drift()).toBe('grew');
  messages = { c: [{ _id: 'm', content: 'Something else entirely.' }] };
  expect(drift()).not.toBeNull();
  messages = { c: [{ _id: 'm', content: args.content }] };
  expect(drift()).toBeNull();
});

test('a read started under a fork\'s temporary id still finds its reply once the thread is under the real id', () => {
  aliases.c = 'real';
  messages = { real: [{ _id: 'm', content: 'All done. See docs. And more.' }] };
  const item = readAloudSheetItem(args)!;
  item.onPress();
  const drift = (started[0] as { drift: () => unknown }).drift;
  expect(drift()).not.toBeNull();
});
