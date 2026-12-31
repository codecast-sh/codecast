// What a person attached and the assistant can't read is never dropped by a
// send: it is drawn over the box, the reason beside it, and send waits until
// it is taken off.
import { beforeAll, expect, mock, test } from 'bun:test';
import React from 'react';
import { HOSTED_FILE_REFUSAL, HOSTED_IMAGE_REFUSAL } from '@codecast/shared/contracts/assistant';
import { hostedAttachmentRefusal } from '../../lib/compose';

const host = (name: string) => name;
function Pressable(props: any) {
  return React.createElement('Pressable', { ...props, style: undefined, onPress: props.disabled ? undefined : props.onPress });
}
mock.module('react-native', () => ({ View: host('View'), Pressable, StyleSheet: { hairlineWidth: 1, create: (s: unknown) => s } }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('expo-haptics', () => ({ impactAsync: async () => {}, ImpactFeedbackStyle: { Light: 'light' } }));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput: host('TextInput') }));
mock.module('@/constants/Theme', () => ({ CHROME_FONT_CAP: 1.3 }));
mock.module('@codecast/web/components/simple/lane', () => ({ LANE_COPY: { home: { placeholder: 'Ask anything' }, conversation: { send: 'Send' } } }));
mock.module('@codecast/web/components/simple/useLaneMail', () => ({ useLaneMailAbilities: () => ({ connected: false, can: {} }) }));
mock.module('@codecast/web/components/simple/starterPool', () => ({ useStarterPool: () => ({ starters: [] }) }));
mock.module('@codecast/web/components/simple/useHostedAskGate', () => ({ useHostedAskGate: () => null }));
mock.module('./hostedTheme', () => ({ HOSTED_RADIUS: 18, useHostedTheme: () => ({ c: {} }), sendDisc: () => ({ style: {}, icon: '' }) }));

let TestRenderer: typeof import('react-test-renderer');
let AssistantStart: typeof import('./AssistantStart').AssistantStart;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ AssistantStart } = await import('./AssistantStart'));
});

test.each([
  ['a picture', { selectedImages: [{}], files: [], preparing: [] }, HOSTED_IMAGE_REFUSAL],
  ['a file', { selectedImages: [], files: [{}], preparing: [] }, HOSTED_FILE_REFUSAL],
  ['a pick still loading', { selectedImages: [], files: [], preparing: [0] }, HOSTED_FILE_REFUSAL],
])('%s holds the send, words kept, until it is taken off', (_name, attached, words) => {
  const sent: string[] = [];
  const sheet = (held: typeof attached) => {
    const refusal = hostedAttachmentRefusal(held);
    return <AssistantStart onStart={(t) => sent.push(t)} onOpenPlan={() => {}} attachments={refusal ? React.createElement('Strip') : null} refusal={refusal} />;
  };
  let tree!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { tree = TestRenderer.create(sheet(attached)); });
  const press = () => TestRenderer.act(() => tree.root.findByProps({ accessibilityLabel: 'Send' }).props.onPress?.());
  TestRenderer.act(() => tree.root.findByType('TextInput' as any).props.onChangeText('What is this?'));

  press();
  expect(sent).toEqual([]);
  expect(tree.root.findAllByType('Strip' as any)).toHaveLength(1);
  expect(tree.root.findByProps({ accessibilityRole: 'alert' }).props.children).toBe(words);

  TestRenderer.act(() => tree.update(sheet({ selectedImages: [], files: [], preparing: [] })));
  expect(tree.root.findByType('TextInput' as any).props.value).toBe('What is this?');
  press();
  expect(sent).toEqual(['What is this?']);
});
