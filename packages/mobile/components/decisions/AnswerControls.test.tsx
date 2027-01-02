// The phone's answer controls on a Ship / No / Revise card (CC-design-5): the
// person's own-words box leads, and it is the Revise note. Revise sends what is
// typed there, or moves into the box when it is empty; a second note box never
// opens. A hosted approval (no own-words box) keeps Revise's own note box.
import { beforeAll, expect, mock, test } from 'bun:test';
import React, { useState } from 'react';

const host = (name: string) => name;
// A disabled Pressable has no press, as on the phone.
function Pressable(props: any) {
  return React.createElement('Pressable', { ...props, style: undefined, onPress: props.disabled ? undefined : props.onPress });
}
const focused: string[] = [];
const TextInput = React.forwardRef((props: any, ref: any) => {
  React.useImperativeHandle(ref, () => ({ focus: () => focused.push(props.accessibilityLabel) }));
  return React.createElement('TextInput', props);
});
mock.module('react-native', () => ({
  View: host('View'), Pressable, TextInput,
  StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 },
}));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput }));
mock.module('expo-haptics', () => ({ selectionAsync: async () => {} }));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: host('FontAwesome') }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('@/constants/Theme', () => ({ Spacing: { sm: 8, md: 12, lg: 16 }, BorderRadius: { sm: 4, md: 8, lg: 12, pill: 99 } }));
// The pictures of a design card have their own test.
mock.module('@/components/decisions/DesignStage', () => ({ DesignStage: () => null }));
mock.module('@/lib/links', () => ({ openLink: () => {} }));
mock.module('@/lib/solColor', () => ({ mixColor: (a: string) => a }));
// The draft as component state: the store's persistence is not what this tests.
mock.module('@codecast/web/hooks/useDecisionDraft', () => ({
  useDecisionDraft: () => {
    const [d, setD] = useState<Record<string, any>>({});
    return [d, (p: any) => setD((cur) => ({ ...cur, ...(typeof p === 'function' ? p(cur) : p) }))];
  },
}));

let TestRenderer: typeof import('react-test-renderer');
let AnswerControls: typeof import('./AnswerControls').AnswerControls;
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ AnswerControls } = await import('./AnswerControls'));
});

const look: any = { text: '#000', muted: '#555', faint: '#777', surface: '#fff', border: '#ddd', picked: 'green', accent: 'blue', onAccent: '#fff', danger: 'red', placeholder: '#999', radius: 8 };
const decision = { kind: 'single' as const, options: [{ label: 'Ship' }, { label: 'No' }, { label: 'Revise' }] };

function mount(ownWords: boolean, d: any = decision) {
  const answers: any[] = [];
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<AnswerControls decisionId="d1" decision={d} onAnswer={(a) => answers.push(a)} look={look} ownWords={ownWords} />); });
  const option = (label: string) => r.root.findAll((n) => (n.type as unknown) === 'Pressable' && n.props.accessibilityRole === 'button' && n.findAll((c) => (c.type as unknown) === 'Text' && c.props.children === label).length > 0)[0];
  const boxes = () => r.root.findAll((n) => (n.type as unknown) === 'TextInput');
  return { r, answers, option, boxes };
}

test('with the own-words box, Revise sends the typed words and no second box opens', () => {
  const { answers, option, boxes } = mount(true);
  expect(boxes()).toHaveLength(1);
  // Empty: Revise moves into the box, answering nothing.
  TestRenderer.act(() => { option('Revise').props.onPress(); });
  expect(answers).toEqual([]);
  expect(focused).toEqual(['Answer in your own words']);
  TestRenderer.act(() => { boxes()[0].props.onChangeText('Keep the greeting'); });
  // Words hold Ship and No, never Revise.
  expect(option('Ship').props.onPress).toBeUndefined();
  TestRenderer.act(() => { option('Revise').props.onPress(); });
  expect(answers).toEqual([{ index: 2, text: 'Revise: Keep the greeting' }]);
  expect(boxes()).toHaveLength(1);
});

test('without it (a hosted approval), Revise opens its own note box', () => {
  const { answers, option, boxes } = mount(false);
  expect(boxes()).toHaveLength(0);
  TestRenderer.act(() => { option('Revise').props.onPress(); });
  expect(answers).toEqual([]);
  expect(boxes()).toHaveLength(1);
});

// A gate on a workflow run reads free text as its gate reply, and a leading option letter as that option, so
// "A few concerns" sent as own words could approve an [A] gate. The phone treats run gates as the web does.
const gate = { kind: 'single' as const, workflow_run_id: 'run1', options: [{ label: 'Approve' }, { label: 'Revise' }] };

test('a run gate with Revise leads with its Revise note, and its Send answers Revise, never bare words', () => {
  const { answers, option, boxes, r } = mount(true, gate);
  expect(boxes()).toHaveLength(1);
  expect(boxes()[0].props.accessibilityLabel).toBe('What should change? This goes back as Revise.');
  TestRenderer.act(() => { boxes()[0].props.onChangeText('A few concerns about the copy'); });
  expect(option('Approve').props.onPress).toBeUndefined();
  const send = r.root.findAll((n) => (n.type as unknown) === 'Pressable' && n.findAll((c) => (c.type as unknown) === 'Text' && c.props.children === 'Send back with this note').length > 0)[0];
  TestRenderer.act(() => { send.props.onPress(); });
  expect(answers).toEqual([{ index: 1, text: 'Revise: A few concerns about the copy' }]);
  expect(answers.some((a) => a.index === undefined)).toBe(false);
});

test('a run gate without Revise has no free-text box', () => {
  const { answers, option, boxes } = mount(true, { ...gate, options: [{ label: 'Approve' }, { label: 'Drop' }] });
  expect(boxes()).toHaveLength(0);
  TestRenderer.act(() => { option('Approve').props.onPress(); });
  expect(answers).toEqual([{ index: 0 }]);
});

test('a change card leads with its Revise note: Send answers Revise, never bare words', () => {
  const { answers, boxes, r } = mount(true, { ...decision, card: {} });
  expect(boxes()).toHaveLength(1);
  TestRenderer.act(() => { boxes()[0].props.onChangeText('Tighten the copy'); });
  const send = r.root.findAll((n) => (n.type as unknown) === 'Pressable' && n.findAll((c) => (c.type as unknown) === 'Text' && c.props.children === 'Send back with this note').length > 0)[0];
  TestRenderer.act(() => { send.props.onPress(); });
  expect(answers).toEqual([{ index: 2, text: 'Revise: Tighten the copy' }]);
});

const form = {
  kind: 'form' as const,
  options: [],
  form: { fields: [
    { key: 'region', label: 'Region', type: 'select', options: ['North', 'South'] },
    { key: 'size', label: 'Size', type: 'select', options: ['Small', 'Large'] },
    { key: 'tell', label: 'Send a notice', type: 'bool' },
  ] },
};

test('a form starts with nothing chosen and is sent only once each menu and yes/no is answered', () => {
  const { r, answers, option } = mount(true, form);
  const chips = () => r.root.findAll((n) => (n.type as unknown) === 'Pressable' && n.props.accessibilityRole === 'radio');
  const chip = (label: string) => chips().find((n) => n.findAll((c) => (c.type as unknown) === 'Text' && c.props.children === label).length > 0)!;
  const red = () => r.root.findAll((n) => (n.type as unknown) === 'Text' && ([] as any[]).concat(n.props.style).some((s) => s?.color === look.danger)).map((n) => n.props.children);
  const press = (label: string) => TestRenderer.act(() => { chip(label).props.onPress(); });
  const send = () => option('Send this answer');
  expect(chips().filter((c) => c.props.accessibilityState.selected)).toHaveLength(0);
  expect(send().props.accessibilityState).toEqual({ disabled: true });
  press('South');
  TestRenderer.act(() => { send().props.onPress(); });
  expect(answers).toEqual([]);
  expect(red()).toEqual(['Size', 'Send a notice']);
  press('Small');
  press('No');
  expect(red()).toEqual([]);
  TestRenderer.act(() => { send().props.onPress(); });
  expect(answers).toEqual([{ json: { region: 'South', size: 'Small', tell: false }, chosen: true }]);
});
