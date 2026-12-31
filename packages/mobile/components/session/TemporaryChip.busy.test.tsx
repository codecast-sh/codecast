// The chip while Delete now reads the end of the session (up to six seconds): busy with the words it had, its own spinner in the clock's
// place, announced to a screen reader, and pressing it again does nothing.
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({ Pressable: host('Pressable'), ActivityIndicator: host('ActivityIndicator'), StyleSheet: { create: <T,>(s: T) => s, hairlineWidth: 1 } }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const palette = new Proxy({}, { get: (_t, k) => `color:${String(k)}` });
mock.module('@/constants/Theme', () => ({
  themedStyles: (build: (t: unknown) => unknown) => build(palette), useTheme: () => palette,
  chipShell: {}, chipQuiet: () => ({}), chipText: {}, CHROME_FONT_CAP: 1.2, CHIP_HEIGHT: 22,
}));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: host('FontAwesome') }));
const sheets: unknown[] = [];
mock.module('@/lib/popups', () => ({ showActionSheet: (...a: unknown[]) => { sheets.push(a); } }));
mock.module('@codecast/web/hooks/useI18n', () => ({ useI18n: () => ({ t: (m: string) => m }) }));
let REVIEWING = true;
mock.module('./temporaryControls', () => ({
  confirmDeleteNow: async () => {}, keepSession: async () => {},
  useTemporaryMark: () => ({ row: { phase: 'active' }, line: '14 min left', chip: '14 min left', deleting: false, reviewing: REVIEWING }),
}));

let TestRenderer: typeof import('react-test-renderer');
let TemporaryChip: typeof import('./TemporaryChip').TemporaryChip;
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  TestRenderer = await import('react-test-renderer');
  ({ TemporaryChip } = await import('./TemporaryChip'));
});

describe('the chip while the read for Delete now is out', () => {
  test('is disabled and busy with its own words and a spinner, and a press does nothing', () => {
    REVIEWING = true;
    let r!: import('react-test-renderer').ReactTestRenderer;
    TestRenderer.act(() => { r = TestRenderer.create(<TemporaryChip conversationId="c1" title="Rename photos" />); });
    const chip = r.root.findByType('Pressable' as never);
    expect(chip.props.disabled).toBe(true);
    expect(chip.props.accessibilityState).toEqual({ disabled: true, busy: true });
    expect(chip.props.accessibilityLabel).toBe('14 min left');
    expect(r.root.findAllByType('ActivityIndicator' as never)).toHaveLength(1);
    expect(r.root.findAllByType('FontAwesome' as never)).toHaveLength(0);
    expect(r.root.findAllByType('Text' as never)[0].children).toEqual(['14 min left']);
    TestRenderer.act(() => { if (!chip.props.disabled) chip.props.onPress(); });
    expect(sheets).toHaveLength(0);
    REVIEWING = false;
    TestRenderer.act(() => { r.update(<TemporaryChip conversationId="c1" title="Rename photos" />); });
    expect(r.root.findByType('Pressable' as never).props.disabled).toBe(false);
    expect(r.root.findAllByType('ActivityIndicator' as never)).toHaveLength(0);
  });
});
