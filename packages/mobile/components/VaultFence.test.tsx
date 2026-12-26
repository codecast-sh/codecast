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
const row = { _id: 'fixture', short_id: 'sec-22', kind: 'login', status: 'ready', has_otp: true as boolean | undefined };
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
const askSecretAccess = async () => { throw new Error('Uncaught Error: Managers unavailable'); };
mock.module('@codecast/web/store/inboxStore', () => ({ useInboxStore: (select: (store: unknown) => unknown) => select({ askSecretAccess }) }));
const callerTells = mock((_error: unknown) => {});
mock.module('@/lib/dispatchFailureNotice', () => ({ callerTells }));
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

test('a failed passkey or access request shows the specific refusal', async () => {
  let tree!: import('react-test-renderer').ReactTestRenderer;
  const render = () => <VaultFence code="sec-22" />;
  await act(async () => { tree = create(render()); });
  try {
    confirm.mockRejectedValueOnce(new Error('Uncaught Error: Passkey expired'));
    await act(async () => { tree.root.findByProps({ accessibilityLabel: 'Reveal Password' }).props.onPress(); });
    expect(JSON.stringify(tree.toJSON())).toContain('Passkey expired');
    row.status = 'locked';
    act(() => tree.update(render()));
    act(() => tree.root.findByType('Input' as never).props.onChangeText('Testing'));
    await act(async () => { await tree.root.findByType('Button' as never).props.onPress(); });
    expect(JSON.stringify(tree.toJSON())).toContain('Managers unavailable');
    // Said under the field, so the root line leaves it out.
    expect(callerTells).toHaveBeenCalledTimes(1);
  } finally {
    row.status = 'ready';
    act(() => tree.unmount());
  }
});

test('older logins offer 2FA unless the metadata explicitly rules it out', async () => {
  let tree!: import('react-test-renderer').ReactTestRenderer;
  row.has_otp = undefined;
  await act(async () => { tree = create(<VaultFence code="sec-22" />); });
  try {
    const controls = () => tree.root.findAllByProps({ accessibilityLabel: 'Reveal 2FA code' });
    expect(controls()).toHaveLength(1);
    await act(async () => { controls()[0].props.onPress(); });
    expect(JSON.stringify(tree.toJSON())).toContain('Hide 2FA code');
    row.has_otp = false;
    act(() => tree.update(<VaultFence code="sec-22" />));
    expect(JSON.stringify(tree.toJSON())).not.toContain('2FA code');
  } finally {
    row.has_otp = true;
    act(() => tree.unmount());
  }
});

test('an inline request stays mounted through an optimistic save and refusal', async () => {
  let tree!: import('react-test-renderer').ReactTestRenderer;
  row.status = 'requested';
  const card = () => <VaultFence code="sec-22" />;
  await act(async () => { tree = create(card()); });
  try {
    const request = () => tree.root.findByType('Request' as never);
    const editor = request();
    const save = () => act(() => {
      editor.props.onFilling(true);
      row.status = 'ready';
      tree.update(card());
    });
    save();
    expect(request()).toBe(editor);
    expect(JSON.stringify(tree.toJSON())).not.toContain('Reveal Password');
    act(() => {
      row.status = 'requested';
      tree.update(card());
      editor.props.onFilling(false);
    });
    expect(request()).toBe(editor);
    save();
    act(() => editor.props.onFilling(false));
    expect(JSON.stringify(tree.toJSON())).toContain('Reveal Password');
  } finally {
    row.status = 'ready';
    act(() => tree.unmount());
  }
});
