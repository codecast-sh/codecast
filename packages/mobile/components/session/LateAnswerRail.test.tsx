// A late answer's row on the phone: the reason and the kept words show whole,
// and the words can be sent as a message, once.
import { beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { parseLateAnswerNotice, formatLateAnswerNotice } from '@codecast/shared/contracts/lateAnswer';

const host = (name: string) => name;
mock.module('react-native', () => ({ View: host('View'), Text: host('Text'), Pressable: host('Pressable'), StyleSheet: { create: <T,>(s: T) => s } }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('expo-haptics', () => ({ impactAsync: async () => {}, ImpactFeedbackStyle: { Light: 'light' } }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
mock.module('@/constants/Theme', () => ({ useTheme: () => ({ orange: '#cb4b16', text: '#111', textMuted: '#555', textDim: '#666', accent: '#268bd2' }) }));
mock.module('@/components/sessionFormat', () => ({ formatRelativeTime: () => '5m' }));
const sent: unknown[][] = [];
let resend = { offered: true, sent: false };
mock.module('@codecast/web/hooks/useLateAnswerResend', () => ({
  useLateAnswerResend: (...args: unknown[]) => ({ ...resend, offered: resend.offered && !!args[0], send: () => void sent.push(args) }),
}));

const refusedCalls: unknown[][] = [];
mock.module('@codecast/web/lib/lateRefusals', () => ({ noteCallRefused: (...args: unknown[]) => void refusedCalls.push(args) }));

const { default: TestRenderer, act } = await import('react-test-renderer');
const { LateAnswerRail } = await import('./LateAnswerRail');
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => { sent.length = 0; refusedCalls.length = 0; resend = { offered: true, sent: false }; });

const said = 'Your answer "Request changes" came too late and was not sent: the agent is not waiting on that request any more. No key was pressed.';
const notes = `${'Keep the old table. '.repeat(40)}\nAnd use <Button> for the retry.`;
function draw(notes: string) {
  let view!: InstanceType<any>;
  act(() => { view = TestRenderer.create(<LateAnswerRail notice={parseLateAnswerNotice(formatLateAnswerNotice({ said, notes }))!} conversationId="c1" timestamp={1} />); });
  return view.root;
}
const texts = (root: any) => root.findAll((n: any) => n.type === 'Text').map((n: any) => n.props);

test('the reason and every word written with the answer show, uncut', () => {
  const props = texts(draw(notes));
  expect(props.map((p: any) => p.children)).toEqual([said, notes, 'Send again', '5m']);
  expect(props.some((p: any) => p.numberOfLines)).toBe(false);
});

test('Send again sends the words of this row, and says Sent once they went', () => {
  const first = draw(notes);
  act(() => first.findByType('Pressable').props.onPress());
  expect(sent).toEqual([[notes, 'c1', 1]]);
  resend.sent = true;
  const root = draw(notes);
  expect(root.findByType('Pressable').props.disabled).toBe(true);
  expect(texts(root).map((p: any) => p.children)).toContain('Sent');
});

test('someone who cannot command the session reads the words and gets no button', () => {
  resend.offered = false;
  const root = draw(notes);
  expect(root.findAll((n: any) => n.type === 'Pressable')).toEqual([]);
  expect(texts(root).map((p: any) => p.children)).toContain(notes);
});

test('an answer that was only a choice offers nothing to send', () => {
  expect(draw('').findAll((n: any) => n.type === 'Pressable')).toEqual([]);
});

test('the row tells the card of the call it names that its answer was refused, and names nothing when it has no call', () => {
  act(() => { TestRenderer.create(<LateAnswerRail notice={{ said, notes, call: 'toolu_1' }} conversationId="c1" timestamp={7} />); });
  expect(refusedCalls).toEqual([['toolu_1', 7]]);
  draw(notes);
  expect(refusedCalls).toHaveLength(1);
});
