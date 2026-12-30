import { useState } from 'react';
import { ActivityIndicator, Linking, Platform, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { useInboxStore, useTrackedStore } from '@codecast/web/store/inboxStore';
import { isParkedDispatchError } from '@codecast/web/store/mutativeMiddleware';
import { wasDispatchFailureReported } from '@codecast/web/lib/dispatchBinding';
import { usePhonePairing } from '@codecast/web/hooks/usePhonePairing';
import { useMyPhone } from '@codecast/web/hooks/useMyPhone';
import {
  AGENT_BLOCK_LABEL,
  agentRowLabel,
  agentFixable,
  agentLeavesTeam,
  formatHandle,
  liveAgentBlock,
  makeAgentPrivate,
  pairingText,
  phoneDeliveryLabel,
  phoneScreen,
  smsLink,
  stoppedPairingText,
} from '@codecast/web/lib/phoneSettings';
import { RecordingMask } from '@/components/RecordingMask';
import { Text as RNText } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { copyToClipboard } from '@/lib/clipboard';
import { appAlert } from '@/lib/popups';
import { showNotice } from '@/lib/undoBar';
import { HideSession } from '@/components/session/HideSession';
import { SettingsScroll, SettingsGroup, ToggleRow, NavRow, settingsStyles } from './SettingsUI';

export const PHONE_TITLE = 'Text messages';

const KINDS = [
  { key: 'text_decisions', label: 'Decisions' },
  { key: 'text_blocked', label: 'Blocked sessions' },
  { key: 'text_deploy_failed', label: 'Failed deploys' },
  { key: 'text_from_team', label: "Teammates' agents" },
] as const;

export function PhoneRow({ source }: { source: 'settings' | 'notifications' }) {
  const router = useRouter();
  const phone = useMyPhone();
  return (
    <NavRow
      icon="comment-o"
      label={PHONE_TITLE}
      detail={phoneDeliveryLabel(phone)}
      onPress={() => router.push((source === 'settings' ? '/settings/phone' : '/settings/phone?source=notifications') as never)}
    />
  );
}

export function PhonePage() {
  const { source } = useLocalSearchParams<{ source?: string }>();
  const focused = useIsFocused();
  const { phone, pairing, stopped, error, retry, replacing, replace, cancelReplace } = usePhonePairing(
    source === 'notifications' || source === 'setup' ? source : 'settings',
    focused,
  );
  const screen = phoneScreen(phone);
  return (
    <SettingsScroll>
      {!replacing && (screen === 'paired' || screen === 'opted_out') ? (
        <Paired optedOut={screen === 'opted_out'} replace={replace} />
      ) : phone && !phone.line ? (
        <SettingsGroup>
          <RNView style={settingsStyles.row}>
            <RNText style={settingsStyles.label}>Codecast’s number isn’t live yet</RNText>
          </RNView>
        </SettingsGroup>
      ) : error ? (
        <SettingsGroup footnote={error}>
          <NavRow label="Try again" trailingIcon="refresh" onPress={retry} />
        </SettingsGroup>
      ) : pairing ? (
        <PairText line={pairing.line} body={pairingText(pairing.token)} stopped={stopped} />
      ) : (
        <ActivityIndicator style={{ marginTop: Spacing.xxl }} />
      )}
      {replacing && (
        <SettingsGroup footnote="Your current phone stays paired until you send the text from the new one.">
          <NavRow label="Cancel" trailingIcon="times" onPress={cancelReplace} />
        </SettingsGroup>
      )}
    </SettingsScroll>
  );
}

function PairText({ line, body, stopped }: { line: string; body: string; stopped: boolean }) {
  useTheme();
  const [manual, setManual] = useState(false);
  const [opened, setOpened] = useState(false);
  const openMessages = async () => {
    try {
      await Linking.openURL(smsLink(line, body, Platform.OS === 'ios' ? 'ios' : 'android'));
      setOpened(true);
    } catch {
      // The native error may include the entire URL. Never report it.
      setOpened(false);
      setManual(true);
    }
  };
  const copy = (value: string, notice: string) =>
    void copyToClipboard(value).then(() => showNotice(notice)).catch(() => showNotice("Couldn't copy"));
  return (
    <>
      <SettingsGroup title="Text with codecast" footnote={stopped ? stoppedPairingText(line) : opened ? "Waiting for your text" : "Send the prefilled text to pair your phone."}>
        <RNView style={styles.formRow}>
          <TouchableOpacity
            onPress={openMessages}
            accessibilityRole="button"
            testID="phone-open-messages"
            style={styles.button}
          >
            <RNText style={styles.buttonText}>Open Messages</RNText>
          </TouchableOpacity>
        </RNView>
      </SettingsGroup>
      <RecordingMask>
        <SettingsGroup title={manual ? 'Copy the number and text' : undefined}>
          <NavRow label={formatHandle(line)} trailingIcon="copy" onPress={() => copy(line, 'Number copied')} />
          {manual ? (
            <NavRow label={body} trailingIcon="copy" onPress={() => copy(body, 'Text copied')} />
          ) : (
            <NavRow label="Show pairing text" trailingIcon="chevron-down" onPress={() => setManual(true)} />
          )}
        </SettingsGroup>
      </RecordingMask>
    </>
  );
}

function Paired({ optedOut, replace }: { optedOut: boolean; replace: () => void }) {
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
  const [hiding, setHiding] = useState(false);
  const makePrivate = () => makeAgentPrivate(useInboxStore.getState() as any, phone.agent_id!, block);
  const fix = () => (agentLeavesTeam(useInboxStore.getState() as any, phone.agent_id!, block) ? setHiding(true) : makePrivate());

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
        {phone.line && <NavRow label="Replace phone" trailingIcon="exchange" onPress={replace} />}
        <NavRow label="Unpair" tone="danger" trailingIcon="chain-broken" onPress={unpair} />
      </SettingsGroup>
      {hiding && phone.agent_id ? <HideSession conversationId={phone.agent_id} title={String((conv as { title?: string | null } | null)?.title ?? '')} act={makePrivate} onClose={() => setHiding(false)} /> : null}
    </>
  );
}

const styles = themedStyles((Theme) =>
  StyleSheet.create({
    formRow: { paddingHorizontal: Spacing.lg, paddingVertical: 10 },
    button: { backgroundColor: Theme.text, borderRadius: 10, paddingVertical: 12, alignItems: 'center', justifyContent: 'center', minHeight: 46 },
    buttonText: { color: Theme.bg, fontSize: 16, fontWeight: '600' },
  }),
);
