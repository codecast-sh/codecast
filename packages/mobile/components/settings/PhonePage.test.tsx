import { expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create } from 'react-test-renderer';

mock.module('react-native', () => ({
  View: 'View', TouchableOpacity: 'TouchableOpacity', ActivityIndicator: 'ActivityIndicator',
  StyleSheet: { create: (s: unknown) => s }, Platform: { OS: 'ios' },
  Linking: { openURL: async () => { throw new Error('No Messages app'); } },
}));
mock.module('@react-navigation/native', () => ({ useIsFocused: () => true }));
mock.module('expo-router', () => ({ useLocalSearchParams: () => ({}), useRouter: () => ({}) }));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: 'Icon' }));
mock.module('@/constants/Theme', () => ({ themedStyles: () => ({}), useTheme: () => ({}), Spacing: {} }));
mock.module('@/components/Themed', () => ({ Text: 'Text' }));
mock.module('@/components/settings/SettingsUI', () => ({
  SettingsScroll: 'Scroll', SettingsGroup: 'Group', NavRow: 'NavRow', ToggleRow: 'ToggleRow', settingsStyles: {},
}));
mock.module('@/lib/popups', () => ({ appAlert: () => { throw Error('Unexpected unpair'); } }));
mock.module('@/components/session/HideSession', () => ({ HideSession: 'HideSession' }));
mock.module('@/lib/undoBar', () => ({ showNotice: () => {} }));
mock.module('@codecast/web/store/mutativeMiddleware', () => ({ isParkedDispatchError: () => false }));
mock.module('@codecast/web/lib/dispatchBinding', () => ({ wasDispatchFailureReported: () => false }));
const track = mock(() => {});
mock.module('@codecast/web/lib/analytics', () => ({ track }));
mock.module('@codecast/web/hooks/useI18n', () => ({ useT: () => (s: string) => s }));

const copied: string[] = [];
mock.module('@/lib/clipboard', () => ({ copyToClipboard: async (s: string) => { copied.push(s); } }));
const phone = {
  line: '+14155550100', handle: '+14155550101', verified: true, pairing_id: null as string | null, pairing_opted_out: false,
  text_decisions: false, text_blocked: true, text_deploy_failed: false, text_from_team: true,
};
let issuance = 0;
const cancelPhoneTokenPairing = mock(async (id: string) => {
  if (state.myPhone.pairing_id === id) state.myPhone = { ...state.myPhone, pairing_id: null };
});
const state = {
  currentUser: { _id: 'fixture' },
  myPhone: phone,
  cancelPhoneTokenPairing,
  startPhoneTokenPairing: async () => {
    const pairing_id = `replacement-${++issuance}`;
    const token = issuance === 1 ? 'TEST-TEST-ABC' : 'TEST-TEST-XYZ';
    state.myPhone = { ...state.myPhone, pairing_id };
    return { pairing_id, line: phone.line, token, expires_at: Date.now() + 900000 };
  },
};
const listeners = new Set<() => void>();
const useInboxStore = Object.assign((select: (s: typeof state) => unknown) => select(state), {
  getState: () => state, subscribe: (notify: () => void) => { listeners.add(notify); return () => listeners.delete(notify); },
});
mock.module('@codecast/web/store/inboxStore', () => ({ useInboxStore, useTrackedStore: () => state }));
mock.module('@codecast/web/hooks/useMyPhone', () => ({ useMyPhone: () => state.myPhone }));

test('replacing a phone keeps the old link until verification and shows all four preferences on the new phone', async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const { PhonePage } = await import('./PhonePage');
  let screen!: ReturnType<typeof create>;
  await act(async () => { screen = create(<PhonePage />); });
  const press = (label: string) => act(async () => { await screen.root.findByProps({ label }).props.onPress(); });
  const settings = () => screen.root.findAllByType('ToggleRow' as any).map((row) => [row.props.label, row.props.value]);
  const original = settings();
  expect(original).toHaveLength(4);
  await press('Replace phone');
  expect(state.myPhone.handle).toBe(phone.handle);
  await press('Cancel');
  expect(cancelPhoneTokenPairing.mock.calls).toEqual([['replacement-1']]);
  expect(state.myPhone).toEqual(phone);
  expect(settings()).toEqual(original);
  await press('Replace phone');
  await act(async () => { await screen.root.findByProps({ testID: 'phone-open-messages' }).props.onPress(); });
  await press('+1 (415) 555-0100');
  await press('Pair my phone with codecast: TEST-TEST-XYZ');
  expect(copied).toEqual([phone.line, 'Pair my phone with codecast: TEST-TEST-XYZ']);
  const hint = () => screen.root.findByProps({ title: 'Text with codecast' }).props.footnote;
  expect(hint()).not.toContain('START');
  state.myPhone = { ...state.myPhone, pairing_opted_out: true };
  await act(async () => { screen.update(<PhonePage />); });
  expect(hint()).toContain('Text START to +1 (415) 555-0100');
  state.myPhone = { ...state.myPhone, handle: '+14155550102', pairing_id: null, pairing_opted_out: false };
  await act(async () => { listeners.forEach((notify) => notify()); });
  expect(screen.root.findByProps({ testID: 'phone-paired-handle' }).props.children).toBe('+1 (415) 555-0102');
  expect(settings()).toEqual(original);
  expect(track.mock.calls).toEqual([
    ['phone_panel_opened', { source: 'settings' }],
    ['phone_pairing_started', {}],
    ['phone_pairing_started', {}],
    ['phone_paired', {}],
  ]);
  await act(async () => { screen.unmount(); });
});
