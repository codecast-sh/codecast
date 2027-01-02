// A closed picture on screen never reaches the iPhone's session recording.
import { beforeAll, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';

mock.module('react-native', () => ({ View: 'View' }));

let TestRenderer: typeof import('react-test-renderer');
let RecordingMask: typeof import('./RecordingMask').RecordingMask;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ RecordingMask } = await import('./RecordingMask'));
});

async function drawn(el: React.ReactElement) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(el); });
  return r.toJSON() as any;
}
const root = join(import.meta.dir, '..');
const source = (file: string) => readFileSync(join(root, file), 'utf8');

test('the mask carries the mark the installed PostHog looks for', async () => {
  const { props } = await drawn(<RecordingMask style={{ flex: 1 }}>x</RecordingMask>);
  expect(props).toMatchObject({ accessibilityLabel: 'ph-no-capture', importantForAccessibility: 'no', collapsable: false, style: { flex: 1 } });
  const theirs = source('node_modules/posthog-react-native/dist/PostHogMaskView.js');
  for (const prop of ['accessibilityLabel:"ph-no-capture"', 'importantForAccessibility:"no"', 'collapsable:false']) expect(theirs).toContain(prop);
});

test('a full screen mask is not the size of the window, which PostHog would skip', async () => {
  const { props } = await drawn(<RecordingMask window>x</RecordingMask>);
  expect(props.accessibilityLabel).toBe('ph-no-capture');
  expect(props.style).toEqual({ position: 'absolute', top: 0, left: 0, right: 0, bottom: -1 });
});

test('switched off it marks nothing', async () => {
  expect((await drawn(<RecordingMask on={false}>x</RecordingMask>)).props.accessibilityLabel).toBeUndefined();
  expect(await drawn(<RecordingMask on={false} window>x</RecordingMask>)).toBe('x');
});

test('every place that draws a closed picture is masked, inline and full screen', () => {
  const markdown = source('components/MarkdownMedia.tsx');
  expect(markdown).toMatch(/if \(picture\.state === 'ready'\) return <MarkdownImage [^>]*\bclosed \/>/);
  expect(markdown).toMatch(/<RecordingMask on=\{closed\} style=[^>]*>\s*<TouchableOpacity/);
  expect(markdown).toMatch(/<CoverModal [^\n]*>\s*<RecordingMask on=\{closed\} window>/);
  const screen = source('app/picture/[token].tsx');
  expect(screen).toMatch(/<RecordingMask style=\{styles\.fill\}>\s*<TouchableOpacity[^\n]*>\s*<RNImage/);
  expect(screen).toMatch(/<ImageGallery [^\n]*\bunrecorded\b/);
  expect(source('components/ImageGallery.tsx')).toMatch(/<CoverModal [^\n]*>\s*<RecordingMask on=\{unrecorded\} window>/);
  expect(source('components/CastCanvas.tsx')).toMatch(/<RecordingMask style=\{styles\.canvas\}>\s*<WebViewComp/);
  const designs = source('components/decisions/DesignStage.tsx');
  expect(designs).toMatch(/<RecordingMask on=\{!!token\} style=\{styles\.fill\}>\s*<Image/);
  expect(designs).toMatch(/<ImageGallery[^>]*\bunrecorded\b/);
});

test('a new reader of closed pictures on the phone has to come through here', () => {
  const readers = [...new Bun.Glob('{app,components,lib,hooks}/**/*.{ts,tsx}').scanSync(root)]
    .filter((file) => !file.includes('.test.') && /\buseClosedPictures?\(/.test(source(file)));
  expect(readers.sort()).toEqual(['app/picture/[token].tsx', 'components/CastCanvas.tsx', 'components/MarkdownMedia.tsx', 'components/decisions/DesignStage.tsx']);
});

test('the pairing number and one-time text stay out of session recordings', () => {
  const page = source('components/settings/PhonePage.tsx');
  const masked = page.match(/<RecordingMask>([\s\S]*?)<\/RecordingMask>/)?.[1];
  expect(masked).toContain('label={formatHandle(line)}');
  expect(masked).toContain('label={body}');
});
