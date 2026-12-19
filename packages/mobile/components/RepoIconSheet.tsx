// Where a repo's icon is changed on the phone: a bottom sheet from the session
// screen's menu. The same picks a project's icon has (a glyph, an emoji, an
// uploaded image; raster only here) plus the two ways back, the plain dot and
// the daemon's guess. Every pick is the local-first setRepoIcon: the row
// repaints at once and the write rides the dispatch. It is the viewer's own
// choice, so a teammate's icon for the repo never changes with it.
import { useState } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useConvex } from 'convex/react';
import { Text, TextInput } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import { BottomSheet } from '@/components/BottomSheet';
import { ProfileIconStrip } from '@/components/ClaudeProfileStrips';
import { RepoIconViewMark } from '@/components/RepoIconMark';
import { appAlert } from '@/lib/popups';
import { pickIconImage, pickedIconProblem } from '@/lib/projectIconPick';
import { repoGlyphChoice } from '@/lib/repoIconMark';
import { uploadUriToStorage } from '@/lib/uploadToStorage';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { useRepoIconIndex } from '@codecast/web/hooks/useRepoIcon';
import { repoKeyOfSession } from '@codecast/web/lib/repoIconRows';
import { firstProjectEmoji } from '@codecast/shared/contracts/projectIcon';
import { repoIconView } from '@codecast/shared/contracts/repoIcon';

export function RepoIconSheet({ session, visible, onClose }: { session: { git_remote_url?: unknown }; visible: boolean; onClose: () => void }) {
  const Theme = useTheme();
  const convex = useConvex();
  const setRepoIcon = useInboxStore((s) => s.setRepoIcon);
  const viewerId = useInboxStore((s) => s.currentUser?._id);
  const index = useRepoIconIndex();
  const [emoji, setEmoji] = useState('');
  const [uploading, setUploading] = useState(false);
  const key = repoKeyOfSession(session);
  if (!key) return null;
  const own = (index.get(key) ?? []).find((r) => String(r.user_id) === String(viewerId));
  const view = repoIconView(own);
  const choice = own?.choice ?? 'guess';
  const set = (next: string) => setRepoIcon(key, next);

  const saveEmoji = () => {
    const found = firstProjectEmoji(emoji);
    if (!found) return;
    set(`emoji:${found}`);
    setEmoji('');
  };
  const upload = async () => {
    setUploading(true);
    try {
      const { picked, unavailable } = await pickIconImage();
      if (unavailable) { appAlert('Not available', 'Uploading an icon needs a build with expo-image-picker.'); return; }
      if (!picked) return;
      const problem = pickedIconProblem(picked);
      if (problem) { appAlert('Pick another image', problem); return; }
      const storageId = await uploadUriToStorage(convex, picked.uri, picked.mime);
      if (!storageId) { appAlert('The upload failed'); return; }
      set(`img:${storageId}`);
    } catch (err) {
      appAlert('Photo library unavailable', err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  };

  return (
    <BottomSheet visible={visible} onClose={onClose}>
      <RNView style={styles.body} testID="repo-icon-sheet">
        <RNView style={styles.head}>
          {view.kind !== 'letter' ? <RepoIconViewMark view={view} size={22} /> : null}
          <Text style={styles.title} numberOfLines={1}>{key.split('/').slice(-2).join('/')}</Text>
        </RNView>
        <ProfileIconStrip picked={view.kind === 'pick' && view.icon.kind === 'glyph' ? view.icon.icon : undefined} color={null} onPick={(icon) => set(repoGlyphChoice(icon))} />
        <RNView style={styles.row}>
          <TextInput
            accessibilityLabel="Emoji"
            value={emoji}
            onChangeText={setEmoji}
            onEndEditing={saveEmoji}
            placeholder="Emoji"
            placeholderTextColor={Theme.textMuted0}
            maxLength={16}
            autoCorrect={false}
            style={styles.input}
          />
          <TouchableOpacity accessibilityRole="button" disabled={uploading} onPress={() => { void upload(); }} style={styles.action} testID="repo-icon-upload">
            <Text style={styles.actionText}>{uploading ? 'Uploading' : 'Upload'}</Text>
          </TouchableOpacity>
        </RNView>
        <RNView style={styles.row}>
          <TouchableOpacity accessibilityRole="button" accessibilityState={{ selected: choice === 'letter' }} onPress={() => { set('letter'); onClose(); }} style={[styles.action, choice === 'letter' && styles.actionOn]} testID="repo-icon-letter">
            <Text style={styles.actionText}>Plain dot</Text>
          </TouchableOpacity>
          {own?.has_guess ? (
            <TouchableOpacity accessibilityRole="button" accessibilityState={{ selected: choice === 'guess' }} onPress={() => { set('guess'); onClose(); }} style={[styles.action, styles.guess, choice === 'guess' && styles.actionOn]} testID="repo-icon-guess">
              {own.guess_image ? <RepoIconViewMark view={{ kind: 'guess', storageId: own.guess_image }} size={16} /> : null}
              <Text style={styles.actionText}>From the repo</Text>
            </TouchableOpacity>
          ) : null}
        </RNView>
      </RNView>
    </BottomSheet>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  body: { paddingHorizontal: 16, paddingTop: 8, gap: 14 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  title: { flex: 1, fontSize: 16, fontWeight: '600', color: Theme.text },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  input: { width: 90, fontSize: 15, color: Theme.text, paddingVertical: 4, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.borderLight },
  action: { paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.border },
  actionOn: { backgroundColor: Theme.bgAlt },
  guess: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  actionText: { fontSize: 14, color: Theme.textSecondary },
}));
