// A theme switch repaints these by themselves: nothing above them draws again.
import { beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import TestRenderer from 'react-test-renderer';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
mock.module('react-native', () => ({
  StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
  Platform: { OS: 'ios', select: (o: any) => o.ios ?? o.default },
  View: host('View'),
  TouchableOpacity: host('TouchableOpacity'),
}));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
mock.module('expo-haptics', () => ({ impactAsync: () => {}, ImpactFeedbackStyle: {} }));
mock.module('@/lib/clipboard', () => ({ copyToClipboard: () => {} }));
mock.module('@/lib/links', () => ({ openLink: () => {} }));
mock.module('@/components/MessageLongPress', () => ({ useMessageLongPress: () => null }));

const { paletteFor, setActiveLook, setActiveScheme } = await import('@/constants/Theme');
const { LabelPill } = await import('./session/LabelPill');
const { DrawerHeading, DrawerRow } = await import('./nav/DrawerRow');
const { HighlightedCodeText } = await import('./CodeText');

const color = (style: any): string | undefined => [style].flat(9).filter(Boolean).reduce((c, s) => s.color ?? c, undefined as string | undefined);
const textColor = (r: TestRenderer.ReactTestRenderer, words: string) =>
  color(r.root.findAll((n) => (n.type as unknown) === 'Text' && [n.props.children].flat().includes(words)).at(-1)!.props.style);

beforeEach(() => { TestRenderer.act(() => { setActiveLook('classic'); setActiveScheme('light'); }); });

const cases: [string, React.ReactElement, string][] = [
  ['the label pill', <LabelPill label={null} empty="+ label" onPress={() => {}} />, '+ label'],
  ['a drawer heading', <DrawerHeading>Teams</DrawerHeading>, 'Teams'],
  ['a drawer row', <DrawerRow icon={null} name="Inbox" onPress={() => {}} />, 'Inbox'],
];
for (const [what, element, words] of cases) {
  test(`${what} takes the colors of the new theme`, () => {
    let r!: TestRenderer.ReactTestRenderer;
    TestRenderer.act(() => { r = TestRenderer.create(element); });
    const before = textColor(r, words);
    // Classic draws some grays the same in light and dark, so the look changes too.
    TestRenderer.act(() => { setActiveScheme('dark'); setActiveLook('modern'); });
    const after = textColor(r, words);
    expect(before).toBeTruthy();
    expect(after).toBeTruthy();
    expect(after).not.toBe(before);
    TestRenderer.act(() => { r.unmount(); });
  });
}

test('a link in highlighted code has the link color of the theme that is on', () => {
  const url = 'https://example.com/a';
  let r!: TestRenderer.ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(<HighlightedCodeText content={`see ${url}`} style={{}} />); });
  expect(textColor(r, url)).toBe(paletteFor('light', 'classic').blue);
  TestRenderer.act(() => { setActiveLook('modern'); });
  expect(textColor(r, url)).toBe(paletteFor('light', 'modern').blue);
  expect(paletteFor('light', 'modern').blue).not.toBe(paletteFor('light', 'classic').blue);
  TestRenderer.act(() => { r.unmount(); });
});
