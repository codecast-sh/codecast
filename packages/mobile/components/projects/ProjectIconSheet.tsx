// Where a project's icon is set on the phone: the project screen's mark opens
// this sheet. It is the Claude profile looks picker (the same icon strip and
// palette) plus an emoji, an uploaded image and a way back to the default
// diamond. Every pick is a local-first updateProject: the mark repaints at
// once and the write rides the dispatch. An upload is the one wait, because the
// write needs the stored file's id.
import { useState } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useConvex } from 'convex/react';
import { Text, TextInput } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import { BottomSheet } from '@/components/BottomSheet';
import { ProfileColorStrip, ProfileIconStrip } from '@/components/ClaudeProfileStrips';
import { ProjectMark } from '@/components/projects/ProjectMark';
import { appAlert } from '@/lib/popups';
import { pickIconImage, pickedIconProblem } from '@/lib/projectIconPick';
import { uploadUriToStorage } from '@/lib/uploadToStorage';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { CLAUDE_PROFILE_COLORS, type ClaudeProfileColor } from '@codecast/shared/contracts/claudeProfileLook';
import { firstProjectEmoji, parseProjectIcon } from '@codecast/shared/contracts/projectIcon';

type SheetProject = { _id: string; title?: string; color?: string; icon?: string };

const asProfileColor = (c: string | undefined): ClaudeProfileColor | null => (CLAUDE_PROFILE_COLORS as readonly string[]).includes(c ?? '') ? (c as ClaudeProfileColor) : null;

export function ProjectIconSheet({ project, visible, onClose }: { project: SheetProject; visible: boolean; onClose: () => void }) {
  const Theme = useTheme();
  const convex = useConvex();
  const updateProject = useInboxStore((s) => s.updateProject);
  const [emoji, setEmoji] = useState('');
  const [uploading, setUploading] = useState(false);
  const parsed = parseProjectIcon(project.icon);
  const set = (fields: { icon?: string; color?: string }) => updateProject(project._id, fields);

  const saveEmoji = () => {
    const found = firstProjectEmoji(emoji);
    if (!found) return;
    set({ icon: `emoji:${found}` });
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
      set({ icon: `img:${storageId}` });
    } catch (err) {
      appAlert('Photo library unavailable', err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  };

  return (
    <BottomSheet visible={visible} onClose={onClose}>
      <RNView style={styles.body} testID="project-icon-sheet">
        <RNView style={styles.head}>
          <ProjectMark icon={project.icon} color={project.color} title={project.title} size={22} />
          <Text style={styles.title} numberOfLines={1}>{project.title}</Text>
        </RNView>
        <ProfileIconStrip picked={parsed?.kind === 'glyph' ? parsed.icon : undefined} color={asProfileColor(project.color)} onPick={(icon) => set({ icon: icon ? `glyph:${icon}` : '' })} />
        <ProfileColorStrip color={project.color ?? null} onPick={(color) => set({ color })} />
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
          <TouchableOpacity accessibilityRole="button" disabled={uploading} onPress={() => { void upload(); }} style={styles.action} testID="project-icon-upload">
            <Text style={styles.actionText}>{uploading ? 'Uploading' : 'Upload'}</Text>
          </TouchableOpacity>
          {parsed ? (
            <TouchableOpacity accessibilityRole="button" onPress={() => set({ icon: '' })} style={styles.action} testID="project-icon-default">
              <Text style={styles.actionText}>Default</Text>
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
  actionText: { fontSize: 14, color: Theme.textSecondary },
}));
