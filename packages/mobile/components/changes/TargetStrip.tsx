// Where the workspace's code runs, over the changes list on the phone (docs/architecture/changes.md CH13), the twin of
// the web's strip: one tile a deploy target, side by side and scrolled across. A tile opens the targets' own screen.
import { ActivityIndicator, ScrollView, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import FontAwesome from '@/components/glyphs/FontAwesome';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { useT } from '@codecast/web/hooks/useI18n';
import { useTileSays } from '@codecast/web/hooks/useTileSays';
import type { TargetTile } from '@codecast/web/lib/changes/targetStrip';
import { compactAge } from '@codecast/web/lib/threadState';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { spoken } from '@/lib/spoken';

function Mark({ tone }: { tone: TargetTile['tone'] }) {
  const Theme = useTheme();
  if (tone === 'going') return <ActivityIndicator size="small" color={Theme.yellow} style={styles.spinner} />;
  if (tone === 'paused') return <FontAwesome name="pause" size={10} color={Theme.orange} />;
  if (tone === 'failed') return <FontAwesome name="times" size={12} color={Theme.red} />;
  return <RNView style={[styles.dot, { backgroundColor: tone === 'unknown' ? Theme.textDim : tone === 'asked' ? Theme.yellow : Theme.green }]} />;
}

/** `opens`: the targets have a screen here. A personal workspace's projects have none. */
export function TargetStrip({ tiles, opens }: { tiles: ReadonlyArray<TargetTile>; opens: boolean }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  const says = useTileSays();
  const now = useCoarseNow(60_000);
  if (!tiles.length) return null;
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.strip} testID="changes-targets">
      {tiles.map((x) => {
        const said = says(x);
        const name = x.internal ? t('internal') : x.name;
        const age = x.live_at ? compactAge(Math.max(0, now - x.live_at)) : null;
        const loud = x.tone === 'failed' ? Theme.red : x.tone === 'paused' ? Theme.orange : Theme.textMuted;
        return (
          <TouchableOpacity key={x.key} style={styles.tile} disabled={!opens} onPress={() => router.push('/deploys' as never)} activeOpacity={0.6} accessibilityRole={opens ? 'link' : 'text'} accessibilityLabel={spoken(opens ? t('Open {name}', { name }) : name, x.repository, said, age)} testID={`changes-target-${x.key}`}>
            <RNView style={styles.head}>
              <RNView style={styles.mark}><Mark tone={x.tone} /></RNView>
              <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.name} numberOfLines={1}>{name}</RNText>
              {age ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.age}>{age}</RNText> : null}
            </RNView>
            <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.says, { color: loud }]} numberOfLines={1}>{x.repository ? `${x.repository} · ${said}` : said}</RNText>
          </TouchableOpacity>
        );
      })}
    </ScrollView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  strip: { gap: 8, paddingHorizontal: Spacing.lg, paddingTop: Spacing.md, paddingBottom: 4 },
  tile: { minWidth: 128, maxWidth: 230, minHeight: 52, justifyContent: 'center', gap: 2, paddingHorizontal: 11, paddingVertical: 7, borderRadius: 9, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.borderLight, backgroundColor: Theme.bg },
  head: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  mark: { width: 12, alignItems: 'center' },
  spinner: { transform: [{ scale: 0.6 }] },
  dot: { width: 7, height: 7, borderRadius: 4 },
  name: { flexShrink: 1, flexGrow: 1, fontSize: 13.5, fontWeight: '600', color: Theme.text },
  age: { fontSize: 11.5, color: Theme.textDim, fontVariant: ['tabular-nums'] },
  says: { fontSize: 12, fontVariant: ['tabular-nums'] },
}));
