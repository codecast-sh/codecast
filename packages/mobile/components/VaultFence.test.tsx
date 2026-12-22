import { expect, mock, test } from 'bun:test';
import React from 'react';
import { presenceRequiredMessage, totp } from '@codecast/shared/contracts/secrets';
import { vaultOtp } from '../lib/vaultOtp';

let change: (state: string) => void;
const AppState = {
  currentState: 'active',
  addEventListener: (_: string, handler: typeof change) => {
    change = state => { AppState.currentState = state; handler(state); };
    return { remove() {} };
  },
};
const row = { _id: 'fixture', short_id: 'sec-22', kind: 'login', status: 'ready', has_otp: true };
const copy = mock(async (_value: string) => {});
const confirm = mock(async () => {
  change('background');
  change('active');
  return 'test-grant';
});
const action = mock(async (_: unknown, args: { grant?: string }) =>
  args.grant ? { payload: { password: 'fixture-password', totp_seed: 'JBSWY3DPEHPK3PXP' } }
    : { error: presenceRequiredMessage('reveal') });
mock.module('react-native', () => ({ AppState, TouchableOpacity: 'Button', View: 'View' }));
mock.module('@react-navigation/native', () => ({ useIsFocused: () => true }));
mock.module('@codecast/web/hooks/useSyncSecrets', () => ({ useHeldSecrets: () => [row], useSecretsLoaded: () => true }));
mock.module('@codecast/web/store/inboxStore', () => ({ useInboxStore: mock() }));
mock.module('@/constants/Theme', () => ({ useTheme: () => ({}) }));
mock.module('@/lib/convex', () => ({ convex: { action } }));
mock.module('@/lib/presence', () => ({ confirmPresence: confirm }));
mock.module('@/lib/clipboard', () => ({ copyToClipboard: copy }));
mock.module('./settings/VaultPage', () => ({ RequestCard: 'Request' }));
mock.module('./Themed', () => ({ Text: 'Text', TextInput: 'Input' }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const { act, create } = await import('react-test-renderer');
const { VaultFence } = await import('./VaultFence');

test('phone signer matches the browser for each supported algorithm', async () => {
  for (const algorithm of ['SHA1', 'SHA256', 'SHA512']) {
    const seed = 'otpauth://totp/test?secret=JBSWY3DPEHPK3PXP&algorithm=' + algorithm;
    expect(await vaultOtp(seed, 59000)).toEqual(await totp(seed, 59000));
  }
});

test('the server can require a passkey handoff and backgrounding masks the result', async () => {
  let tree!: import('react-test-renderer').ReactTestRenderer;
  await act(async () => { tree = create(<VaultFence code="sec-22" />); });
  const press = (accessibilityLabel: string) => act(async () => {
    tree.root.findByProps({ accessibilityLabel }).props.onPress();
  });
  const rendered = () => JSON.stringify(tree.toJSON());
  try {
    expect(action).not.toHaveBeenCalled();
    await press('Reveal Password');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(rendered()).toContain('fixture-password');
    await press('Hide Password');
    expect(rendered()).not.toContain('fixture-password');
    await press('Copy Password');
    expect(copy).toHaveBeenCalledWith('fixture-password');
    expect(rendered()).not.toContain('fixture-password');
    await press('Reveal 2FA code');
    expect(rendered()).toContain('Hide 2FA code');
    act(() => change('background'));
    expect(rendered()).not.toContain('Hide 2FA code');
  } finally {
    act(() => tree.unmount());
  }
});
