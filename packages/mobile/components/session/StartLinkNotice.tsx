// The new-session sheet opened from a priority, before Send (web
// components/priorities/StartLinkNotice): when the session would not land
// where its priority is (web lib/priorityStartLink startLinkForecast), one
// line saying so, and where sharing would fix it, one press that shares a
// summary with the priority's team. Nothing is shared by default. When it
// lands on a team other than the active one, one line says which.
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { api as _api } from '@codecast/convex/convex/_generated/api';
import { useQueryNoThrow } from '@codecast/web/hooks/useQueryNoThrow';
import { activeTeamIdOf } from '@codecast/web/lib/activeTeam';
import { priorityWorkspaceIn } from '@codecast/web/lib/priorityStartFolder';
import { startLinkForecast, type StartDestination } from '@codecast/web/lib/priorityStartLink';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { Text } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';

const api = _api as any;

/** `shared`: the person pressed Share summary, which the create carries as its team visibility; one press takes it back. */
export function StartLinkNotice({ priority, path, shared, onShare }: { priority: string; path: string; shared: boolean; onShare: (on: boolean) => void }) {
  useTheme();
  const workspace = useInboxStore((s) => priorityWorkspaceIn(s as any, priority) ?? '');
  const activeTeam = useInboxStore((s) => activeTeamIdOf(s) ?? '');
  const destination = useQueryNoThrow(api.sessionVisibilityPreview.creationTeam, { path: path || undefined, priority }).data as StartDestination;
  const forecast = startLinkForecast(workspace || undefined, destination, { visibility: shared ? 'summary' : undefined });
  // The sheet has no sharing control of its own (web's NewSessionSharing), so the share this notice made is undone here.
  if (shared && !forecast && destination) {
    return (
      <View style={styles.notice} testID="start-link-notice-sharing">
        <Text style={styles.words}>Summary shared with {destination.team_name} · on {priority}</Text>
        <TouchableOpacity style={styles.share} onPress={() => onShare(false)} accessibilityRole="button" testID="start-link-unshare">
          <Text style={styles.shareText}>Don't share</Text>
        </TouchableOpacity>
      </View>
    );
  }
  if (!forecast) {
    if (!destination || workspace !== `team:${destination.team_id}` || destination.team_id === activeTeam) return null;
    return <Text style={styles.words} numberOfLines={1} testID="start-link-notice-shared">Shared with {destination.team_name} · on {priority}</Text>;
  }
  const words = forecast.kind === 'folder'
    ? `This folder belongs to ${forecast.team}: not on ${priority}`
    : forecast.kind === 'locked' ? `This folder is private: not on ${priority}` : `Private: not on ${priority}`;
  return (
    <View style={styles.notice} testID={`start-link-notice-${forecast.kind}`}>
      <Text style={styles.words}>{words}</Text>
      {forecast.kind === 'private' && (
        <TouchableOpacity style={styles.share} onPress={() => onShare(true)} accessibilityRole="button" testID="start-link-share">
          <Text style={styles.shareText}>Share summary with {forecast.team}</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  notice: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 8, rowGap: 4, marginTop: 8 },
  words: { flexShrink: 1, fontSize: 13, lineHeight: 18, color: Theme.textDim },
  share: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 12, borderRadius: 8, borderWidth: 1, borderColor: Theme.border },
  shareText: { fontSize: 13, fontWeight: '600', color: Theme.text },
}));
