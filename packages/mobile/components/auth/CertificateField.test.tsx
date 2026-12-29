// What the certificate row does with a pick and an import that end after the
// person left the form: neither the file nor the opened identity may stay.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import type { CertDraft } from '@/lib/clientCert';

const host = (name: string) => name;
mock.module('react-native', () => ({
  ActivityIndicator: host('ActivityIndicator'),
  StyleSheet: { create: <T,>(styles: T) => styles },
  TouchableOpacity: host('TouchableOpacity'),
  View: host('View'),
  Platform: { OS: 'ios' },
}));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput: host('TextInput') }));
mock.module('@/constants/Theme', () => ({
  BorderRadius: {}, FontSize: {}, Spacing: {}, themedStyles: (build: (theme: object) => unknown) => build({}), useTheme: () => ({}),
}));

const log: string[] = [];
type Later<T> = { promise: Promise<T>; settle: (value: T) => void };
function later<T>(): Later<T> {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { settle = resolve; });
  return { promise, settle };
}
const INFO = { subject: 'Alice Phone', issuer: 'Example CA', notBefore: 1, notAfter: 4_000_000_000_000 };
let pick: Later<unknown>;
let stage: Later<{ handle: string; info: typeof INFO }>;
mock.module('@/lib/optionalNative', () => ({ optionalNative: () => ({ getDocumentAsync: () => pick.promise }) }));
mock.module('@/lib/clientCertConfig', () => ({
  clientCertSupported: () => true,
  discardPickedFile: (uri: string) => { log.push(`file ${uri}`); },
  discardStagedCert: (handle: string) => { log.push(`staged ${handle}`); },
  stageClientCert: () => stage.promise,
}));

let TestRenderer: typeof import('react-test-renderer');
let CertificateField: typeof import('./CertificateField').CertificateField;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  TestRenderer = await import('react-test-renderer');
  ({ CertificateField } = await import('./CertificateField'));
});
beforeEach(() => {
  log.length = 0;
  pick = later();
  stage = later();
});

const EMPTY: CertDraft = { saved: null, locked: false, staged: null, removed: false };
const PICKED = { canceled: false, assets: [{ uri: 'file:///tmp/me.p12', name: 'me.p12' }] };

function open(extra: { offered?: boolean; onPrompt?: (open: boolean) => void } = {}) {
  const changes: CertDraft[] = [];
  let tree!: import('react-test-renderer').ReactTestRenderer;
  // StrictMode mounts, unmounts and mounts again: the row must still work after it.
  TestRenderer.act(() => { tree = TestRenderer.create(<React.StrictMode><CertificateField draft={EMPTY} onChange={(d) => changes.push(d)} {...extra} /></React.StrictMode>); });
  const press = (label: string) => TestRenderer.act(async () => { tree.root.findByProps({ accessibilityLabel: label }).props.onPress(); });
  const settle = (done: () => void) => TestRenderer.act(async () => { done(); });
  return { changes, press, settle, leave: () => TestRenderer.act(() => tree.unmount()) };
}

test('an import that ends while the form is open hands over the identity and drops the file', async () => {
  const row = open();
  await row.press('Add certificate');
  await row.settle(() => pick.settle(PICKED));
  await row.press('Import certificate');
  await row.settle(() => stage.settle({ handle: 'h1', info: INFO }));
  expect(row.changes).toEqual([{ ...EMPTY, staged: { handle: 'h1', info: INFO } }]);
  expect(log).toEqual(['file file:///tmp/me.p12']);
});

test('an import that ends after the form is gone drops the identity it opened', async () => {
  const row = open();
  await row.press('Add certificate');
  await row.settle(() => pick.settle(PICKED));
  await row.press('Import certificate');
  row.leave();
  expect(log).toEqual(['file file:///tmp/me.p12']);
  await row.settle(() => stage.settle({ handle: 'h1', info: INFO }));
  expect(log).toEqual(['file file:///tmp/me.p12', 'staged h1']);
  expect(row.changes).toEqual([]);
});

test('a file picked after the form is gone is deleted', async () => {
  const row = open();
  await row.press('Add certificate');
  row.leave();
  await row.settle(() => pick.settle(PICKED));
  expect(log).toEqual(['file file:///tmp/me.p12']);
});

test('the form is told while the passphrase prompt is open, and when it is not', async () => {
  const told: boolean[] = [];
  const row = open({ onPrompt: (isOpen) => told.push(isOpen) });
  await row.press('Add certificate');
  await row.settle(() => pick.settle(PICKED));
  expect(told[told.length - 1]).toBe(true);
  await row.press('Cancel certificate import');
  expect(told[told.length - 1]).toBe(false);
  // Leaving with the prompt open ends it too.
  pick = later();
  await row.press('Add certificate');
  await row.settle(() => pick.settle(PICKED));
  expect(told[told.length - 1]).toBe(true);
  row.leave();
  expect(told[told.length - 1]).toBe(false);
});

test('a row that is not offered draws nothing', async () => {
  const row = open({ offered: false });
  await expect((async () => row.press('Add certificate'))()).rejects.toThrow();
  row.leave();
});
