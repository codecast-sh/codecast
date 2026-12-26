// A server deep link survives the authenticated login route's unmount and is
// consumed only by the signed-out login screen that can actually use it.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  ActivityIndicator: host('ActivityIndicator'),
  StyleSheet: { create: <T,>(styles: T) => styles },
  TouchableOpacity: host('TouchableOpacity'),
  View: host('View'),
  Platform: { OS: 'ios' },
}));
mock.module('@/components/Themed', () => ({ Text: host('Text'), TextInput: host('TextInput') }));
const THEME = {
  inputPlaceholder: '#777', textMuted: '#555', accentAmber: '#f90', borderLight: '#ddd',
  bgAlt: '#eee', text: '#111', inputBg: '#fff', inputBorder: '#ccc', red: '#d00',
};
mock.module('@/constants/Theme', () => ({
  BorderRadius: { lg: 8, md: 4 }, FontSize: { sm: 12, md: 14, lg: 18 }, Spacing: { md: 8, xl: 16, lg: 12, sm: 4, xs: 2 },
  themedStyles: (build: (theme: typeof THEME) => unknown) => build(THEME), useTheme: () => THEME,
}));

const auth = { isAuthenticated: false, isLoading: false };
mock.module('@/lib/auth', () => ({ useAuth: () => auth }));
mock.module('@/lib/convex', () => ({ CONVEX_URL: 'https://convex.codecast.sh', IS_CUSTOM_SERVER: false }));
mock.module('@/lib/popups', () => ({ appAlert: () => {} }));
const savedHeaders = new Map<string, Array<{ name: string; value: string }>>();
mock.module('@/lib/accessHeadersConfig', () => ({ BOOT_ACCESS_HEADERS: [], storedAccessHeaders: (url: string) => savedHeaders.get(url) ?? [] }));
mock.module('@expo/vector-icons', () => ({ Ionicons: host('Ionicons') }));
const discarded: string[] = [];
const discardedFiles: string[] = [];
// The document picker the certificate row opens: one file, always the same.
mock.module('@/lib/optionalNative', () => ({
  optionalNative: () => ({ getDocumentAsync: async () => ({ canceled: false, assets: [{ uri: 'file:///tmp/me.p12', name: 'me.p12' }] }) }),
}));
mock.module('@/lib/clientCertConfig', () => ({
  storedCertDraft: () => ({ saved: null, locked: false, staged: null, removed: false }),
  storedClientCertState: () => null,
  storedClientCert: () => null,
  discardStagedCert: (handle: string) => { discarded.push(handle); },
  discardPickedFile: (uri: string) => { discardedFiles.push(uri); },
  stageClientCert: async () => { throw new Error('not used'); },
  clientCertSupported: () => true,
}));
const switched: unknown[][] = [];
const checked: unknown[][] = [];
let probe: unknown = null;
let refusal: string | null = null;
let switchResult: Promise<boolean> | boolean = true;
mock.module('@/lib/serverSwitch', () => ({
  checkServer: async (...args: unknown[]) => { checked.push(args); if (!probe) throw new Error('not used'); return probe; },
  switchServer: async (...args: unknown[]) => { switched.push(args); return switchResult; },
  removeServer: async () => {},
  addRefusal: () => refusal,
}));
const keychain = new Map<string, string>();
mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 1, AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 2,
  getItem: (key: string) => keychain.get(key) ?? null, setItem: () => {}, deleteItemAsync: async () => {},
}));

let TestRenderer: typeof import('react-test-renderer');
let ServerSwitch: typeof import('./ServerSwitch').ServerSwitch;
let getPendingServerLink: typeof import('@/lib/pendingServerLink').getPendingServerLink;
let setPendingServerLink: typeof import('@/lib/pendingServerLink').setPendingServerLink;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ ServerSwitch } = await import('./ServerSwitch'));
  ({ getPendingServerLink, setPendingServerLink } = await import('@/lib/pendingServerLink'));
});

beforeEach(() => {
  auth.isAuthenticated = false;
  auth.isLoading = false;
  setPendingServerLink(null);
  keychain.clear();
  switched.length = 0;
  discarded.length = 0;
  discardedFiles.length = 0;
  switchResult = true;
  checked.length = 0;
  savedHeaders.clear();
  probe = null;
  refusal = null;
});

async function mount() {
  let renderer!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { renderer = TestRenderer.create(<ServerSwitch />); });
  return renderer;
}

async function unmount(renderer: import('react-test-renderer').ReactTestRenderer) {
  await TestRenderer.act(async () => { renderer.unmount(); });
}

test('authenticated and loading login mounts leave the pending link for the signed-out screen', async () => {
  const url = 'https://convex.example.com';
  for (const state of [
    { isAuthenticated: true, isLoading: false },
    { isAuthenticated: false, isLoading: true },
  ]) {
    auth.isAuthenticated = state.isAuthenticated;
    auth.isLoading = state.isLoading;
    setPendingServerLink(url);
    const renderer = await mount();
    expect(getPendingServerLink()).toBe(url);
    expect(renderer.root.findAllByType('TextInput' as never)).toHaveLength(0);
    await unmount(renderer);
  }

  auth.isAuthenticated = false;
  auth.isLoading = false;
  const renderer = await mount();
  expect(getPendingServerLink()).toBeNull();
  expect(renderer.root.findByType('TextInput' as never).props.value).toBe(url);
  await unmount(renderer);
});

test('the sign-in screen lists the known servers and a tap switches without signing anything out', async () => {
  keychain.set('codecast.servers', JSON.stringify({
    v: 1, defaultNs: '', servers: [{ url: 'https://convex.example.com', webOrigin: null, ns: 'convexexamplecom' }],
  }));
  keychain.set('__convexAuthRefreshToken_httpsconvexcodecastsh', 'token');
  const renderer = await mount();
  const rows = renderer.root.findAll((n) => n.props.accessibilityRole === 'button' && typeof n.props.accessibilityLabel === 'string' && /Switch to|current server/.test(n.props.accessibilityLabel));
  expect(rows.map((r) => r.props.accessibilityLabel)).toEqual(['convex.codecast.sh, current server', 'Switch to convex.example.com']);
  const text = JSON.stringify(renderer.toJSON());
  expect(text).toContain('Signed in');
  expect(text).toContain('Signed out');
  await TestRenderer.act(async () => { rows[1].props.onPress(); });
  expect(switched).toEqual([['https://convex.example.com', null]]);
  await unmount(renderer);
});

async function checkAndConnect(url: string, rows: Array<{ name: string; value: string; saved?: string }> = [], cert?: import('@/lib/clientCert').CertDraft) {
  const { ServerForm } = await import('./ServerForm');
  let renderer!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(<ServerForm start={{ input: url, rows: rows as never, savedFor: null, cert }} onClose={() => {}} />);
  });
  const textOf = (n: import('react-test-renderer').ReactTestInstance): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
  const pressing = (label: string) => renderer.root.findAll((n) => n.type === ('TouchableOpacity' as never) && textOf(n) === label)[0];
  await TestRenderer.act(async () => { await pressing('Check').props.onPress(); });
  return { renderer, pressing };
}

test('Connect hands the switch the stamp the server reported, not the address that was typed', async () => {
  probe = { ok: true, url: 'https://phone-proxy.example.com', host: 'phone-proxy.example.com', compat: 'ok', info: { apiLevel: 1, webOrigin: null, serverStamp: '127.0.0.1:3210' } };
  const { renderer, pressing } = await checkAndConnect('https://phone-proxy.example.com');
  await TestRenderer.act(async () => { pressing('Connect').props.onPress(); });
  expect(switched).toEqual([['https://phone-proxy.example.com', null, [], '127.0.0.1:3210', null]]);
  await unmount(renderer);
});

test('Check refuses an address that reads as another server to the app, so there is no Connect', async () => {
  probe = { ok: true, url: 'https://convex-codecast.sh', host: 'convex-codecast.sh', compat: 'ok', info: null };
  refusal = 'That address looks like convex.codecast.sh to the app and could read its sign-in';
  const { renderer, pressing } = await checkAndConnect('https://convex-codecast.sh');
  expect(JSON.stringify(renderer.toJSON())).toContain('could read its sign-in');
  expect(pressing('Connect')).toBeUndefined();
  expect(switched).toEqual([]);
  await unmount(renderer);
});

// Adding a server that is already listed (typed again, or from a codecast://server
// link) shows no saved rows, so nothing typed must not read as "no headers".
const LISTED = 'https://convex.example.com';
const PROXY_HEADER = { name: 'CF-Access-Client-Id', value: 'saved-value' };

test('adding a listed server again, with no headers typed, keeps the access headers saved for it', async () => {
  savedHeaders.set(LISTED, [PROXY_HEADER]);
  probe = { ok: true, url: LISTED, host: 'convex.example.com', compat: 'ok', info: null };
  const { renderer, pressing } = await checkAndConnect(LISTED);
  // The proxy that needs them is asked with them too.
  expect(checked[0][1]).toEqual([PROXY_HEADER]);
  await TestRenderer.act(async () => { pressing('Connect').props.onPress(); });
  expect(switched).toEqual([[LISTED, null, [PROXY_HEADER], null, null]]);
  await unmount(renderer);
});

test('headers typed for a listed server replace its saved ones, and an unlisted address gets none', async () => {
  savedHeaders.set(LISTED, [PROXY_HEADER]);
  probe = { ok: true, url: LISTED, host: 'convex.example.com', compat: 'ok', info: null };
  const typed = { name: 'X-Gate', value: 'typed-value' };
  const first = await checkAndConnect(LISTED, [typed]);
  await TestRenderer.act(async () => { first.pressing('Connect').props.onPress(); });
  expect(switched).toEqual([[LISTED, null, [typed], null, null]]);
  await unmount(first.renderer);

  switched.length = 0;
  probe = { ok: true, url: 'https://new.example.com', host: 'new.example.com', compat: 'ok', info: null };
  const second = await checkAndConnect('https://new.example.com');
  await TestRenderer.act(async () => { second.pressing('Connect').props.onPress(); });
  expect(switched).toEqual([['https://new.example.com', null, [], null, null]]);
  await unmount(second.renderer);
});

test('a certificate staged in the form is checked against the server and handed to the switch', async () => {
  const info = { subject: 'Alice Phone', issuer: 'Example CA', notBefore: 1, notAfter: 4102444800000 };
  probe = { ok: true, url: 'https://new.example.com', host: 'new.example.com', compat: 'ok', info: null };
  const { renderer, pressing } = await checkAndConnect('https://new.example.com', [], { saved: null, staged: { handle: 'h9', info }, removed: false });
  expect(checked[0][2]).toEqual({ handle: 'h9', keepStored: false });
  await TestRenderer.act(async () => { pressing('Connect').props.onPress(); });
  expect(switched).toEqual([['https://new.example.com', null, [], null, { kind: 'set', handle: 'h9' }]]);
  expect(JSON.stringify(renderer.toJSON())).toContain('With certificate Alice Phone');
  await unmount(renderer);
});

const STAGED_INFO = { subject: 'Alice Phone', issuer: 'Example CA', notBefore: 1, notAfter: 4102444800000 };
const STAGED = { saved: null, staged: { handle: 'h9', info: STAGED_INFO }, removed: false };

test('a switch that failed keeps the staged identity for another press, and leaving the form discards it', async () => {
  probe = { ok: true, url: 'https://new.example.com', host: 'new.example.com', compat: 'ok', info: null };
  const { renderer, pressing } = await checkAndConnect('https://new.example.com', [], STAGED);
  switchResult = false;
  await TestRenderer.act(async () => { await pressing('Connect').props.onPress(); });
  expect(discarded).toEqual([]);
  switchResult = true;
  await TestRenderer.act(async () => { await pressing('Connect').props.onPress(); });
  expect(switched).toHaveLength(2);
  expect(switched[1][4]).toEqual({ kind: 'set', handle: 'h9' });
  // The second one worked: the identity is written, so the form lets go of it.
  expect(discarded).toEqual(['h9']);
  await unmount(renderer);
  expect(discarded).toEqual(['h9']);
});

test('leaving the form after a failed switch discards the staged identity', async () => {
  probe = { ok: true, url: 'https://new.example.com', host: 'new.example.com', compat: 'ok', info: null };
  const { renderer, pressing } = await checkAndConnect('https://new.example.com', [], STAGED);
  switchResult = false;
  await TestRenderer.act(async () => { await pressing('Connect').props.onPress(); });
  await unmount(renderer);
  expect(discarded).toEqual(['h9']);
});

test('a second press on Connect while the first is being written does nothing', async () => {
  probe = { ok: true, url: 'https://new.example.com', host: 'new.example.com', compat: 'ok', info: null };
  const { renderer, pressing } = await checkAndConnect('https://new.example.com', [], STAGED);
  let finish!: (ok: boolean) => void;
  switchResult = new Promise<boolean>((resolve) => { finish = resolve; });
  await TestRenderer.act(async () => {
    const first = pressing('Connect').props.onPress();
    await pressing('Connect').props.onPress();
    finish(true);
    await first;
  });
  expect(switched).toHaveLength(1);
  await unmount(renderer);
});

// The build's own server (codecast.sh, the default of this build) never gets a
// certificate: Connect would drop it without a word, so the row is not offered.
const OWN = 'https://convex.codecast.sh';

async function openForm(url: string, cert?: import('@/lib/clientCert').CertDraft) {
  const { ServerForm } = await import('./ServerForm');
  let renderer!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(<ServerForm start={{ input: url, rows: [], savedFor: null, cert }} onClose={() => {}} />);
  });
  const textOf = (n: import('react-test-renderer').ReactTestInstance): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
  const button = (label: string) => renderer.root.findAll((n) => n.type === ('TouchableOpacity' as never) && textOf(n) === label)[0];
  const labelled = (label: string) => renderer.root.findAll((n) => n.props.accessibilityLabel === label && n.type === ('TouchableOpacity' as never))[0];
  return { renderer, button, labelled };
}

test('the certificate row is offered for a self-hosted address, and not for the build\'s own server', async () => {
  const own = await openForm(OWN);
  expect(own.labelled('Add certificate')).toBeUndefined();
  await unmount(own.renderer);
  const hosted = await openForm('https://new.example.com');
  expect(hosted.labelled('Add certificate')).toBeDefined();
  await unmount(hosted.renderer);
});

test('an identity staged for another address is not carried to the build\'s own server', async () => {
  probe = { ok: true, url: OWN, host: 'convex.codecast.sh', compat: 'ok', info: null };
  const { renderer, pressing } = await checkAndConnect(OWN, [], STAGED);
  // Nothing is shown as presented, and the switch is handed no certificate change.
  expect(JSON.stringify(renderer.toJSON())).not.toContain('With certificate');
  expect(checked[0][2]).toEqual({ handle: null, keepStored: true });
  await TestRenderer.act(async () => { pressing('Connect')?.props.onPress(); });
  expect(switched.every((call) => call[4] === null)).toBe(true);
  await unmount(renderer);
});

test('a switch to the build\'s own server lets go of an identity staged before the address changed', async () => {
  probe = { ok: true, url: OWN, host: 'convex.codecast.sh', compat: 'ok', info: null };
  // The typed header makes Connect a switch: this run is on that server already.
  const { renderer, pressing } = await checkAndConnect(OWN, [{ name: 'X-Proxy-Token', value: 'made-up' }], STAGED);
  await TestRenderer.act(async () => { await pressing('Connect').props.onPress(); });
  expect(switched.map((call) => call[4])).toEqual([null]);
  // The app restarts with the form still open, so leaving it would be too late.
  expect(discarded).toEqual(['h9']);
  await unmount(renderer);
  expect(discarded).toEqual(['h9']);
});

test('Check waits while the passphrase prompt is open, and the picked file stays until it is done', async () => {
  probe = { ok: true, url: 'https://new.example.com', host: 'new.example.com', compat: 'ok', info: null };
  const form = await openForm('https://new.example.com');
  await TestRenderer.act(async () => { await form.labelled('Add certificate').props.onPress(); });
  expect(form.labelled('Import certificate')).toBeDefined();
  // Held: the button is disabled, and the address field's own Go does nothing either.
  expect(form.button('Check').props.disabled).toBe(true);
  const address = form.renderer.root.findAll((n) => n.props.placeholder === 'https://convex.example.com')[0];
  await TestRenderer.act(async () => { await address.props.onSubmitEditing(); });
  await TestRenderer.act(async () => { await form.button('Check').props.onPress?.(); });
  expect(checked).toEqual([]);
  expect(discardedFiles).toEqual([]);
  expect(form.labelled('Import certificate')).toBeDefined();
  // Cancelled: the file goes, and Check works again.
  await TestRenderer.act(async () => { form.labelled('Cancel certificate import').props.onPress(); });
  expect(discardedFiles).toEqual(['file:///tmp/me.p12']);
  expect(form.button('Check').props.disabled).toBe(false);
  await TestRenderer.act(async () => { await form.button('Check').props.onPress(); });
  expect(checked).toHaveLength(1);
  await unmount(form.renderer);
});
