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
mock.module('@/lib/accessHeadersConfig', () => ({ BOOT_ACCESS_HEADERS: [], storedAccessHeaders: () => [] }));
mock.module('@expo/vector-icons', () => ({ Ionicons: host('Ionicons') }));
mock.module('@/lib/serverSwitch', () => ({
  checkServer: async () => { throw new Error('not used'); },
  switchServer: async () => {},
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
