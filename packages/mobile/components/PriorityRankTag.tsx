// On a session row filed under one of the viewer's priorities: a target when
// the row is the session that runs the priority, its rank
// (the title is in its label), the handicap its workspace carries this hour,
// which a mod publishes ("#2 +1"), then that workspace's mark when it is not
// the active one (web's PriorityRankChip). A tap opens the priority's screen;
// the nested Pressable wins the touch over the row's own.
import { Pressable, StyleSheet } from 'react-native';
import { router } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import { Text } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { handicapText, rankTitle, workspaceMarkOf, type PriorityRankLabel } from '@codecast/web/store/priorityOrder';
import { TEAM_ICON_EMOJI } from '@/lib/teamIconEmoji';

/** `neutral`: grey, on a row that asks nothing of the eye (Shipping,
 *  Sleeping); `workspaceMark` false leaves the workspace's mark off, as on a
 *  Shipping row, where a rocket mark would read as the section's own. */
export function PriorityRankTag({ rank, neutral = false, workspaceMark = true }: { rank: NonNullable<PriorityRankLabel>; neutral?: boolean; workspaceMark?: boolean }) {
  const Theme = useTheme();
  const teams = useInboxStore((s) => (rank.workspace ? s.teams : null));
  const viewerId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const mark = rank.workspace ? workspaceMarkOf(rank.workspace, teams, viewerId) : null;
  return (
    <Pressable
      style={styles.rank}
      hitSlop={8}
      onPress={() => router.push(`/priority/${rank.shortId}` as never)}
      accessibilityRole="link"
      accessibilityLabel={rankTitle(rank, mark)}
    >
      {rank.own && <Feather name="target" size={9} color={neutral ? Theme.textMuted : Theme.cyan} />}
      <Text style={[styles.text, neutral && { color: Theme.textMuted }]} numberOfLines={1}>
        #{rank.rank}
      </Text>
      {!!rank.handicap && (
        <Text style={[styles.text, styles.handicap]} numberOfLines={1} testID="priority-rank-handicap">{handicapText(rank.handicap)}</Text>
      )}
      {mark && workspaceMark && (mark.personal
        ? <Feather name="user" size={9} color={Theme.textMuted0} />
        : mark.icon && TEAM_ICON_EMOJI[mark.icon]
          ? <Text style={styles.emoji}>{TEAM_ICON_EMOJI[mark.icon]}</Text>
          : <Feather name="users" size={9} color={Theme.textMuted0} />)}
    </Pressable>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  rank: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    maxWidth: 160,
    flexShrink: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.border,
    borderRadius: 4,
    paddingHorizontal: 3,
    overflow: 'hidden',
  },
  text: {
    flexShrink: 1,
    fontSize: 10,
    fontWeight: '600',
    color: Theme.cyan,
  },
  handicap: {
    fontWeight: '400',
    color: Theme.textMuted,
  },
  emoji: {
    fontSize: 8,
  },
}));
