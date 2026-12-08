import { expect, test } from 'bun:test';
import { composeFromMessage, useCompose } from './compose';

// A message's "New session from this message" (the long-press sheet in
// app/session/[id].tsx) opens the native new-session sheet holding the whole
// message, quoted under a link back to it; nothing opens on the web.
test('opens the new-session sheet seeded with the whole message, quoted and linked back', () => {
  const reply = Array.from({ length: 80 }, (_, i) => `point ${i} from the call`).join('\n');
  const before = useCompose.getState().opens;
  composeFromMessage('conv1', 'msg1', reply, 'Deal assistant');
  const s = useCompose.getState();
  expect(s.open).toBe(true);
  expect(s.opens).toBe(before + 1);
  expect(s.seed!.startsWith('From [Deal assistant](https://codecast.sh/conversation/conv1#msg-msg1):\n> point 0 from the call\n')).toBe(true);
  expect(s.seed!.endsWith('> point 79 from the call\n\n')).toBe(true);
});

test('a message with no words opens nothing', () => {
  useCompose.setState({ open: false });
  composeFromMessage('conv1', 'msg1', '   ');
  expect(useCompose.getState().open).toBe(false);
});
