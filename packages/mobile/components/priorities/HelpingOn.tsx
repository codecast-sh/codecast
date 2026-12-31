// "Helping on" above the phone's Priorities list (web's HelpingOnStrip): the
// live sessions the viewer started on teammates' priorities (web's
// lib/priorityGlance helpingOn), one 44pt row each: the session's mark in
// the rank column, then its priority's owner's face, the priority and the
// session. A row opens the session's screen (its target, as its item line
// does). Its label ends with the word its mark says. The first
// HELPING_SHOWN rows show (the order puts the ones that need the viewer
// first); "+n more" opens the rest, for this visit only.
import { memo, useState } from 'react';
import { useRouter } from 'expo-router';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { helpingTitle, type HelpingItem } from '@codecast/web/lib/priorityGlance';
import { sessionRowStatus } from '@codecast/web/lib/priorityList';
import { HELPING_SHOWN } from '@codecast/web/components/priorities/glance';
import { SessionStatusMark } from '@/components/marks';
import { itemRoute, itemTitle } from '@/lib/prioritiesList';
import { OwnerFace } from '@/components/priorities/PrioritiesToolbar';

/** Memoized: the list re-renders on every key typed in its search with the same items. */
export const HelpingOn = memo(function HelpingOn({ items }: { items: HelpingItem[] }) {
  useTheme();
  const router = useRouter();
  const [all, setAll] = useState(false);
  if (!items.length) return null;
  const more = items.length - HELPING_SHOWN;
  const shown = all || more <= 0 ? items : items.slice(0, HELPING_SHOWN);
  return (
    <RNView style={styles.section} testID="priorities-helping-on">
      <RNView style={styles.head}>
        <RNView style={styles.markCol} />
        <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.label}>HELPING ON</RNText>
        <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.label, styles.count]}>{items.length}</RNText>
      </RNView>
      {shown.map((item) => (
        <TouchableOpacity
          key={item.session.id}
          onPress={() => { const route = itemRoute(item.session); if (route) router.push(route as never); }}
          style={styles.row}
          activeOpacity={0.6}
          accessibilityRole="link"
          accessibilityLabel={helpingTitle(item)}
          testID={`priorities-helping-${item.session.short_id}`}
        >
          <RNView style={styles.markCol}><SessionStatusMark status={sessionRowStatus(item.session).mark} size={12} /></RNView>
          <OwnerFace row={item.row} size={16} />
          <RNText numberOfLines={1} style={styles.text}>
            <RNText style={styles.priority}>{item.row.title}</RNText>
            <RNText style={styles.dot}>{'  ·  '}</RNText>
            <RNText style={styles.session}>{itemTitle(item.session)}</RNText>
          </RNText>
        </TouchableOpacity>
      ))}
      {more > 0 && (
        <TouchableOpacity
          onPress={() => setAll((a) => !a)}
          style={styles.more}
          activeOpacity={0.6}
          accessibilityRole="button"
          accessibilityState={{ expanded: all }}
          testID="priorities-helping-more"
        >
          <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.label}>{all ? 'SHOW LESS' : `+${more} MORE`}</RNText>
        </TouchableOpacity>
      )}
    </RNView>
  );
});

const styles = themedStyles((Theme) => StyleSheet.create({
  section: { paddingBottom: 8 },
  // The list's heading line: a mark in the rank column (18), the name at the titles' edge (gap 8).
  head: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 30, paddingTop: 8 },
  markCol: { width: 18, alignItems: 'center' },
  label: { fontSize: 11, fontWeight: '600', color: Theme.textDim, letterSpacing: 0.5, fontVariant: ['tabular-nums'] },
  count: { fontWeight: '400' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44 },
  // At the titles' edge (rank column 18 + gap 8).
  more: { alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center', marginLeft: 26 },
  text: { flex: 1, minWidth: 0, fontSize: 13.5, lineHeight: 18 },
  priority: { color: Theme.text },
  dot: { color: Theme.textDim },
  session: { color: Theme.textMuted },
}));
