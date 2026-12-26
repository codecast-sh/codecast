// Settings › Phone on the phone (web components/settings/PhoneSettings.tsx):
// pair this phone's number with codecast's own number, so agents can text the
// person and the person can text their agents. The same states as the web,
// from the same myPhone singleton and the same store actions; the screen and
// its state logic (lib/phoneSettings) are shared, only the drawing is native.
// The pairing code is held here, in the screen that asked: the server keeps
// only its hash. The screen flips to paired from the feed when the text lands.
import { useState } from 'react';
import { ActivityIndicator, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { useInboxStore, useTrackedStore } from '@codecast/web/store/inboxStore';
import { isParkedDispatchError } from '@codecast/web/store/mutativeMiddleware';
import { wasDispatchFailureReported } from '@codecast/web/lib/dispatchBinding';
import type { PairingStart } from '@codecast/web/store/phoneSettingsSlice';
import { useMyPhone } from '@codecast/web/hooks/useMyPhone';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import {
  AGENT_BLOCK_LABEL,
  agentRowLabel,
  agentFixable,
  formatHandle,
  liveAgentBlock,
  makeAgentPrivate,
  normalizeHandle,
  phoneScreen,
  spacedCode,
} from '@codecast/web/lib/phoneSettings';
import { Text as RNText, TextInput } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { copyToClipboard } from '@/lib/clipboard';
import { appAlert } from '@/lib/popups';
import { showNotice } from '@/lib/undoBar';
import { SettingsScroll, SettingsGroup, ToggleRow, NavRow, settingsStyles } from './SettingsUI';

type Started = PairingStart & { handle: string };

const KINDS = [
  { key: 'text_decisions', label: 'Decisions' },
  { key: 'text_blocked', label: 'Blocked sessions' },
  { key: 'text_deploy_failed', label: 'Failed deploys' },
  { key: 'text_from_team', label: "Teammates' agents" },
] as const;

function errorWords(e: unknown): string {
  const raw = String((e as Error)?.message ?? e);
  const m = /Uncaught Error: ([^\n]+)/.exec(raw);
  return (m ? m[1] : raw).trim();
}

/** The Settings tab's row detail: the state in one word. */
export function phoneDetail(phone: ReturnType<typeof useInboxStore.getState>['myPhone'] | undefined): string | undefined {
  const s = phoneScreen(phone);
  return s === 'paired' ? 'Paired' : s === 'pairing' ? 'Waiting' : s === 'opted_out' ? 'Texts off' : s === 'unpaired' ? 'Off' : undefined;
}

export function PhonePage() {
  const phone = useMyPhone();
  const screen = phoneScreen(phone);
  const [started, setStarted] = useState<Started | null>(null);
  // The press lives here, above both screens: the draft shows the pairing
  // screen at once, and a refusal rolls it back to the form, which must still
  // hold the number and say why.
  const pair = usePairPress(setStarted);
  const [typed, setTyped] = useState('');
  if (screen === 'loading') {
    return (
      <SettingsScroll>
        <ActivityIndicator style={{ marginTop: Spacing.xxl }} />
      </SettingsScroll>
    );
  }
  return (
    <SettingsScroll>
      {screen === 'unpaired' ? (
        <PairForm line={phone!.line} pair={pair} typed={typed} setTyped={setTyped} />
      ) : screen === 'pairing' ? (
        <PairingWait handle={phone!.handle!} line={started?.line ?? phone!.line} started={started?.handle === phone!.handle ? started : null} pair={pair} />
      ) : (
        <Paired optedOut={screen === 'opted_out'} />
      )}
    </SettingsScroll>
  );
}

function usePairPress(onStarted: (p: Started) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const press = (typed: string) => {
    const handle = normalizeHandle(typed);
    if (!handle || handle.includes('@')) {
      setError('Enter the number with its country code, like +1 415 555 0100');
      return;
    }
    setBusy(true);
    setError(null);
    useInboxStore
      .getState()
      .startPhonePairing(handle)
      .then((r) => onStarted({ ...r, handle }))
      .catch((e) => {
        if (!isParkedDispatchError(e) && !wasDispatchFailureReported(e)) setError(errorWords(e));
      })
      .finally(() => setBusy(false));
  };
  return { press, busy, error };
}

type PairPress = ReturnType<typeof usePairPress>;

function PrimaryButton({ label, busy, disabled, onPress, testID }: { label: string; busy?: boolean; disabled?: boolean; onPress: () => void; testID?: string }) {
  const Theme = useTheme();
  const off = disabled || busy;
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={off}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={label}
      testID={testID}
      style={[styles.button, { backgroundColor: Theme.accent, opacity: off ? 0.5 : 1 }]}
    >
      {busy ? <ActivityIndicator color="#fff" /> : <RNText style={styles.buttonText}>{label}</RNText>}
    </TouchableOpacity>
  );
}

function PairForm({ line, pair, typed, setTyped }: { line: string | null; pair: PairPress; typed: string; setTyped: (v: string) => void }) {
  const { press, busy, error } = pair;
  return (
    <SettingsGroup title="Your number" footnote={!line ? "Codecast's number isn't live yet" : (error ?? undefined)}>
      <RNView style={styles.formRow}>
        <TextInput
          style={styles.input}
          value={typed}
          onChangeText={setTyped}
          placeholder="+1 415 555 0100"
          keyboardType="phone-pad"
          textContentType="telephoneNumber"
          autoComplete="tel"
          returnKeyType="go"
          onSubmitEditing={() => line && press(typed)}
          testID="phone-number-input"
        />
      </RNView>
      <RNView style={styles.formRow}>
        <PrimaryButton label="Get code" busy={busy} disabled={!typed.trim() || !line} onPress={() => press(typed)} testID="phone-get-code" />
      </RNView>
    </SettingsGroup>
  );
}

function PairingWait({ handle, line, started, pair }: { handle: string; line: string | null; started: PairingStart | null; pair: PairPress }) {
  const Theme = useTheme();
  const now = useCoarseNow(15_000);
  const { press, busy, error } = pair;
  const live = started && started.expires_at > now ? started : null;
  const unpair = () =>
    void useInboxStore.getState().unpairPhone().catch((e) => {
      if (!isParkedDispatchError(e) && !wasDispatchFailureReported(e)) showNotice("Couldn't save. Try again");
    });
  return (
    <>
      <SettingsGroup title="Your number">
        <NavRow label={formatHandle(handle)} detail="Change" trailingIcon="pencil" onPress={unpair} />
      </SettingsGroup>
      {live ? (
        <SettingsGroup>
          <RNView style={styles.codeBlock} testID="phone-pair-code">
            <RNText style={styles.caption}>Text this code</RNText>
            <RNText style={styles.code} selectable>{spacedCode(live.code)}</RNText>
            <RNText style={styles.caption}>to</RNText>
            {line ? (
              <TouchableOpacity
                onPress={() => void copyToClipboard(line).then(() => showNotice('Number copied'))}
                style={styles.lineButton}
                accessibilityRole="button"
                accessibilityLabel={`Copy ${formatHandle(line)}`}
              >
                <RNText style={[styles.line, { color: Theme.accent }]}>{formatHandle(line)}</RNText>
                <FontAwesome name="copy" size={14} color={Theme.textMuted} />
              </TouchableOpacity>
            ) : null}
            <RNView style={[styles.pill, { backgroundColor: Theme.bgHighlight }]}>
              <RNText style={[styles.pillText, { color: Theme.textMuted }]}>Waiting for your text</RNText>
            </RNView>
          </RNView>
        </SettingsGroup>
      ) : (
        <SettingsGroup footnote={error ?? undefined}>
          <RNView style={styles.formRow}>
            <PrimaryButton label="New code" busy={busy} onPress={() => press(handle)} testID="phone-new-code" />
          </RNView>
        </SettingsGroup>
      )}
    </>
  );
}

function Paired({ optedOut }: { optedOut: boolean }) {
  const Theme = useTheme();
  const router = useRouter();
  const s = useTrackedStore([
    (st) => st.myPhone,
    (st) => (st.myPhone?.agent_id ? st.conversations[st.myPhone.agent_id] : undefined),
    (st) => (st.myPhone?.agent_id ? st.sessions[st.myPhone.agent_id] : undefined),
  ]);
  const phone = s.myPhone!;
  const conv = phone.agent_id ? (s.conversations[phone.agent_id] ?? s.sessions[phone.agent_id]) : null;
  const block = liveAgentBlock(phone, conv as any);
  const failed = (e: unknown) => {
    if (!isParkedDispatchError(e) && !wasDispatchFailureReported(e)) showNotice("Couldn't save. Try again");
  };
  // Unpair stops every text both ways, so it asks first.
  const unpair = () =>
    appAlert(`Unpair ${formatHandle(phone.handle)}?`, 'Codecast stops texting it, and texts from it stop reaching your agents.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Unpair', style: 'destructive', onPress: () => void useInboxStore.getState().unpairPhone().catch(failed) },
    ]);
  const setKind = (key: (typeof KINDS)[number]['key'], on: boolean) => void useInboxStore.getState().setPhoneTextKinds({ [key]: on }).catch(failed);
  const fix = () => makeAgentPrivate(useInboxStore.getState() as any, phone.agent_id!, block);

  return (
    <>
      <SettingsGroup
        title="Your phone"
        footnote={optedOut ? `You texted STOP. Text START to ${formatHandle(phone.line)} to turn them back on.` : undefined}
      >
        <RNView style={settingsStyles.row}>
          <RNText style={[settingsStyles.label, { flex: 1 }]} testID="phone-paired-handle">{formatHandle(phone.handle)}</RNText>
          <RNText style={[settingsStyles.detail, { color: optedOut ? Theme.red : Theme.green }]}>{optedOut ? 'Texts off' : 'Paired'}</RNText>
        </RNView>
        {!optedOut ? (
          <RNView style={settingsStyles.row}>
            <RNText style={[settingsStyles.label, { flex: 1 }]}>Codecast's number</RNText>
            <RNText style={settingsStyles.detail}>{formatHandle(phone.line)}</RNText>
          </RNView>
        ) : null}
      </SettingsGroup>
      {!optedOut ? (
        <SettingsGroup title="Text me">
          {KINDS.map((k) => (
            <ToggleRow key={k.key} label={k.label} value={phone[k.key]} onValueChange={(on) => setKind(k.key, on)} />
          ))}
        </SettingsGroup>
      ) : null}
      <SettingsGroup title={agentRowLabel(block)}>
        {!block ? (
          <RNView style={settingsStyles.row}>
            <RNText style={[settingsStyles.label, { flex: 1 }]}>Private</RNText>
            <FontAwesome name="check" size={14} color={Theme.green} />
          </RNView>
        ) : agentFixable(block) && phone.agent_id ? (
          <NavRow label="Make private" description={AGENT_BLOCK_LABEL[block]} trailingIcon="lock" onPress={fix} />
        ) : (
          <NavRow
            label={block === 'no_anchor' ? 'Set up' : 'Open'}
            description={AGENT_BLOCK_LABEL[block]}
            onPress={() => router.push((phone.agent_id ? `/session/${phone.agent_id}` : '/org') as never)}
          />
        )}
      </SettingsGroup>
      <SettingsGroup>
        <NavRow label="Unpair" tone="danger" trailingIcon="chain-broken" onPress={unpair} />
      </SettingsGroup>
    </>
  );
}

const styles = themedStyles((Theme) =>
  StyleSheet.create({
    formRow: { paddingHorizontal: Spacing.lg, paddingVertical: 10 },
    input: { fontSize: 18, paddingVertical: 8, color: Theme.text },
    button: { borderRadius: 10, paddingVertical: 12, alignItems: 'center', justifyContent: 'center', minHeight: 46 },
    buttonText: { color: '#fff', fontSize: 16, fontWeight: '600' },
    codeBlock: { alignItems: 'center', paddingVertical: Spacing.xl, gap: 10 },
    caption: { fontSize: 12, color: Theme.textMuted, textTransform: 'uppercase', letterSpacing: 1.2 },
    code: { fontSize: 40, fontWeight: '600', color: Theme.text, letterSpacing: 6 },
    lineButton: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4, paddingHorizontal: 8 },
    line: { fontSize: 18 },
    pill: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4, marginTop: 4 },
    pillText: { fontSize: 12 },
  }),
);
