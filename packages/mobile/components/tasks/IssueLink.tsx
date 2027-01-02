import type { ReactNode } from 'react';
import { StyleSheet, TouchableOpacity } from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { useWebColor } from '@/components/marks';
import { useLinkLongPress } from '@/components/CodeText';
import { openLink } from '@/lib/links';
import { Spacing } from '@/constants/Theme';
import { trackerName } from '@/lib/taskTrackerView';
import { TRACKER_LOOK } from '@codecast/web/lib/appLook';
import { TrackerMark } from './TrackerMark';

const MARK = 12;

/**
 * An issue in its tracker, the phone's twin of web's IssueLink: the tracker's
 * own logo and the issue's name, opening the issue in its tracker the way an
 * outside page opens (links.openLink). It needs only the tracker, the name and
 * the address. It names its tracker and its issue to a screen reader once, as
 * one link: `words` is the plain text of a label drawn as nodes.
 *
 * `row` stands alone (a task's head) and is a 44pt target; `inline` sits in a
 * line of prose like the other pills, as tall as its text. With no address (a
 * Kaneo task has none: its base address is a secret) it is the same mark and
 * name, and not pressable.
 */
export function IssueLink({ provider, label, words, url, variant = 'inline' }: { provider: string; label: ReactNode; words?: string; url: string; variant?: 'inline' | 'row' }) {
  const color = useWebColor(TRACKER_LOOK[provider]?.accent ?? 'var(--sol-green)');
  const onLongPress = useLinkLongPress(url);
  const name = trackerName(provider);
  // A label of nodes (a named link with code or bold in it) is drawn as they are,
  // and spoken as the words the author wrote, so the tracker is said once and not instead of them.
  const said = typeof label === 'string' ? label : words;
  const spoken = said ? `${name}: ${said}` : name;
  const open = url ? () => { void openLink(url); } : undefined;
  if (variant === 'inline') {
    return (
      <RNText
        style={[styles.pill, { color, backgroundColor: color + '1a' }]}
        onPress={open}
        onLongPress={url ? onLongPress : undefined}
        accessibilityRole={url ? 'link' : undefined}
        accessibilityLabel={spoken}
        suppressHighlighting
        testID={`issue-link-${provider}`}
      >
        <TrackerMark id={provider} size={MARK} silent />
        {/* NBSP so the logo never strands on the previous line when the link wraps */}
        {'\u00A0'}{label}
      </RNText>
    );
  }
  return (
    <TouchableOpacity
      style={styles.row}
      onPress={open}
      onLongPress={url ? onLongPress : undefined}
      disabled={!url}
      activeOpacity={0.6}
      accessibilityRole={url ? 'link' : undefined}
      accessibilityLabel={spoken}
      testID={`issue-link-${provider}`}
    >
      <TrackerMark id={provider} size={MARK} silent />
      <RNText style={[styles.rowLabel, { color }]} numberOfLines={1}>{label}</RNText>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  pill: { fontFamily: 'JetBrainsMono-Regular', fontSize: 11, fontWeight: '600', paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, marginBottom: Spacing.xs, alignSelf: 'flex-start', flexShrink: 1 },
  rowLabel: { fontFamily: 'JetBrainsMono-Regular', fontSize: 13, fontWeight: '600' },
});
