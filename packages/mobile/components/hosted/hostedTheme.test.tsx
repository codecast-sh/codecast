// The assistant's parts wear the app's own look: its colours come from the
// palette the app is in, in light and in dark, and follow a flip.
import { expect, mock, test } from 'bun:test';
import React from 'react';
import TestRenderer from 'react-test-renderer';

mock.module('react-native', () => ({ StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 }, Platform: { OS: 'ios', select: (o: any) => o.ios ?? o.default } }));
const { paletteFor, setActiveLook, setActiveScheme } = await import('@/constants/Theme');
const { useHostedTheme } = await import('./hostedTheme');

test('the colours are the active look and scheme, and follow each flip', () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  let sheet = '';
  function Probe() {
    sheet = useHostedTheme().c.sheet;
    return null;
  }
  TestRenderer.act(() => { TestRenderer.create(<Probe />); });
  for (const look of ['classic', 'modern', 'classic'] as const) {
    for (const scheme of ['light', 'dark'] as const) {
      TestRenderer.act(() => { setActiveLook(look); setActiveScheme(scheme); });
      expect(sheet).toBe(paletteFor(scheme, look).card);
    }
  }
  expect(paletteFor('dark', 'modern').card).not.toBe(paletteFor('dark', 'classic').card);
});
