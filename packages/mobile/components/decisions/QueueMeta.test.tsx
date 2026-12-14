// The asker line both phone surfaces draw (the open decision card and the inbox row): a card codecast asked names
// codecast, never the session it hangs on.
import { expect, mock, test } from 'bun:test';
import type { QueueItem } from '@codecast/web/lib/decisionQueue';

mock.module('react-native', () => ({ View: 'View', StyleSheet: { create: <T,>(s: T) => s } }));
mock.module('@/components/Themed', () => ({ Text: 'Text' }));
mock.module('@/constants/Theme', () => ({ useTheme: () => ({}), chipShell: {}, chipText: {}, chipTint: () => ({}), CHROME_FONT_CAP: 1.2 }));
mock.module('@/constants/fonts', () => ({ codeFont: {} }));

const { askingSessionLine } = await import('./QueueMeta');

const item = (over: Partial<QueueItem> = {}): QueueItem => ({
  key: 'decide:d1', source: 'decide', conversationId: 'c1', question: 'q', options: [], blocking: true, createdAt: 1,
  session: { _id: 'c1', title: 'Still happening?', project_path: '/home/ubuntu/work/union-mobile' } as QueueItem['session'],
  ...over,
});

test('a session-asked card names its project and title', () => {
  expect(askingSessionLine(item())).toBe('union-mobile · Still happening?');
});

test('a card codecast asked names codecast, not the session it hangs on', () => {
  expect(askingSessionLine(item({ askerLabel: 'codecast, which keeps this checkout on main' }))).toBe('codecast, which keeps this checkout on main');
});
