// Settings › Voice: whether the composers offer a mic (dictation), whether
// codecast may learn the viewer's voice from the recordings where they are
// named, how much it holds, and a way to delete it. The switches have one home
// each, currentUser.dictation_enabled and currentUser.voice_id_enabled; the
// counts are the myVoiceprint singleton. All are written on the store's draft,
// so a flip or a delete shows in the same tick (setDictationEnabled, setReadAloud,
// setVoiceIdEnabled, deleteMyVoiceprints).
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { isRefusedDispatchError } from '@codecast/web/store/mutativeMiddleware';
import { wasDispatchFailureReported } from '@codecast/web/lib/dispatchBinding';
import { useMyVoiceprint } from '@codecast/web/hooks/useSyncCalls';
import { ledgerLines } from '@codecast/web/components/consequential/roleOnline';
import { voiceIdLedger } from '@codecast/web/components/settings/voiceIdLedger';
import { formatRelativeTime } from '@/components/sessionFormat';
import { View as RNView } from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { DICTATION_LANGUAGES, dictationLanguageLabel } from '@codecast/shared/contracts/dictation';
import { appAlert, showActionSheet } from '@/lib/popups';
import { vendorBlockOf } from '@/lib/dictation';
import { setDictationLanguage, useDictationLanguage } from '@/lib/dictationLanguage';
import { showNotice } from '@/lib/undoBar';
import { readAloudAvailable } from '@/lib/readAloud/available';
import { useSettingsUser } from './SettingsPages';
import { SettingsScroll, SettingsGroup, ToggleRow, NavRow, settingsStyles } from './SettingsUI';

export function voiceDetail(user: any): string {
  const on = [user?.dictation_enabled === true && 'Dictation', !!user?.read_aloud && 'Read aloud', !!user?.voice_id_enabled && 'Recognition'].filter(Boolean);
  return on.length ? on.join(', ') : 'Off';
}

export function VoicePage() {
  const user = useSettingsUser();
  const mine = useMyVoiceprint();
  const on = !!user?.voice_id_enabled;
  const count = mine?.count ?? 0;
  // Only a write the server refused for good is an error: the store puts the old value back and this says so. A dropped
  // connection or a write parked for the next sign-in is still queued and goes through on its own, with the switch where
  // the person put it, so it says nothing. Nor does this repeat a refusal the app's own message already showed.
  const failed = (e: unknown) => {
    if (isRefusedDispatchError(e) && !wasDispatchFailureReported(e)) showNotice("Couldn't save. Try again");
  };

  const dictation = user?.dictation_enabled === true;
  // A team that may not send speech to OpenAI strikes every mic; the switch
  // stays the person's own, so it keeps working and the line says why.
  const dictationBlocked = useInboxStore(vendorBlockOf);
  const setDictation = (v: boolean) => void useInboxStore.getState().setDictationEnabled(v).catch(failed);

  // The language is this phone's own choice (lib/dictationLanguage), not the account's.
  const language = useDictationLanguage();
  const pickLanguage = () =>
    showActionSheet(
      'Dictation language',
      DICTATION_LANGUAGES.map((l) => ({ label: l.label, selected: l.code === language, onPress: () => setDictationLanguage(l.code) })),
    );

  const readAloud = user?.read_aloud === 'on';
  const setReadAloud = (v: boolean) => void useInboxStore.getState().setReadAloud(v).catch(failed);
  // Read new replies rests on Read aloud (same voice, key and limit): its row shows only while that is on.
  const readReplies = readAloud && user?.read_aloud_replies === 'on';
  const setReadReplies = (v: boolean) => void useInboxStore.getState().setReadAloudReplies(v).catch(failed);

  const set = (v: boolean) => void useInboxStore.getState().setVoiceIdEnabled(v).catch(failed);
  const flip = (v: boolean) => {
    // On grants codecast a person's voice: the review comes first (what is
    // kept, who sees it, how to stop), the same ledger the web shows.
    if (v) {
      const l = voiceIdLedger();
      return appAlert(l.subject ? `${l.name}: ${l.subject}` : l.name, ledgerLines(l).join('\n'), [
        { text: l.keep ?? 'Not now', style: 'cancel' },
        { text: l.confirm, onPress: () => set(true) },
      ]);
    }
    if (!count) return set(false);
    appAlert('Turn off voice recognition?', `This deletes ${samples(count)} of your voice.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Turn off', style: 'destructive', onPress: () => set(false) },
    ]);
  };
  const remove = () =>
    appAlert(`Delete ${samples(count)}?`, undefined, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => void useInboxStore.getState().deleteMyVoiceprints().catch(failed),
      },
    ]);

  return (
    <SettingsScroll>
      <SettingsGroup footnote={dictationBlocked ?? 'A mic in the message boxes types what you say.'}>
        <ToggleRow label="Dictation" value={dictation} onValueChange={setDictation} />
        {dictation ? <NavRow label="Language" detail={dictationLanguageLabel(language)} onPress={pickLanguage} /> : null}
      </SettingsGroup>
      {/* Where this binary cannot play a clip the switch would do nothing here (it stays for someone who already turned it on). */}
      {readAloudAvailable() || readAloud ? (
        <SettingsGroup footnote="Press and hold a reply, then choose Read aloud.">
          <ToggleRow label="Read aloud" value={readAloud} onValueChange={setReadAloud} />
          {readAloud ? <ToggleRow label="Read new replies" value={readReplies} onValueChange={setReadReplies} /> : null}
        </SettingsGroup>
      ) : null}
      <SettingsGroup footnote="Stores samples of your voice. Only you see them.">
        <ToggleRow label="Recognize my voice" value={on} onValueChange={flip} />
      </SettingsGroup>
      {on || count ? (
        <SettingsGroup title="Samples">
          <RNView style={settingsStyles.row}>
            <RNText style={[settingsStyles.label, { flex: 1 }]}>{count ? samples(count) : 'No samples yet'}</RNText>
            {count && mine?.last_added_at ? (
              <RNText style={settingsStyles.detail}>Last added {formatRelativeTime(mine.last_added_at)}</RNText>
            ) : null}
          </RNView>
          {count ? <NavRow label="Delete samples" tone="danger" trailingIcon="trash-o" onPress={remove} /> : null}
        </SettingsGroup>
      ) : null}
    </SettingsScroll>
  );
}

function samples(n: number): string {
  return `${n} sample${n === 1 ? '' : 's'}`;
}
