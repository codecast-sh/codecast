// Where a change stands, in the lifecycle's own words (docs/architecture/changes.md CH2). A row in a list draws the
// small track every pill draws, then the word; a change's own screen has its stages below, so its head says the state's
// glyph and the word at reading size.
import { StyleSheet, View as RNView, type StyleProp, type TextStyle } from 'react-native';
import Feather from '@/components/glyphs/Feather';
import { nowElapsed, sentence, type LifecycleNow } from '@codecast/shared/changeLifecycle';
import { useNowWhen } from '@codecast/web/hooks/useCoarseNow';
import { useT } from '@codecast/web/hooks/useI18n';
import type { ChangeReference } from '@codecast/web/lib/changes/reference';
import { Text as RNText } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { ChangeWords, NOW_GLYPH } from '@/components/ChangeText';
import { changeColor } from '@/lib/changeColor';
import { RelativeTime } from '@/components/RelativeTime';

/** How long a now in motion has lasted, or null for one that stands still. */
const useElapsed = (now: LifecycleNow): string | null => nowElapsed(now, useNowWhen((at) => nowElapsed(now, at) ?? '', 15_000));

export function ChangeNow({ at, style, testID }: { at: ChangeReference; style?: StyleProp<TextStyle>; testID?: string }) {
  const Theme = useTheme();
  const t = useT();
  const n = at.lifecycle.now;
  const elapsed = useElapsed(n);
  const word = sentence(t(n.word));
  return (
    <RNText style={[{ color: changeColor(Theme, n.tone) }, style]} accessibilityLabel={[word, n.detail, elapsed].filter(Boolean).join(', ')} testID={testID}>
      <ChangeWords at={at} leads />
      {`  ${word}`}
      {n.detail ? <RNText style={{ color: Theme.textMuted }}>{` · ${n.detail}`}</RNText> : null}
      {elapsed ? <RNText style={{ color: Theme.textMuted }}>{` · ${elapsed}`}</RNText> : null}
    </RNText>
  );
}

/** The now of the change on screen, and when it settled there. Only its word is announced as it moves: a clock beside it would be read out at every tick. */
export function ChangeStands({ now, at, testID }: { now: LifecycleNow; /** When a change that has settled did (web lib/changes/page settledTime). */ at?: number | null; testID: string }) {
  const Theme = useTheme();
  const t = useT();
  const elapsed = useElapsed(now);
  const tint = changeColor(Theme, now.tone);
  const glyph = NOW_GLYPH[now.state];
  const word = sentence(t(now.word));
  return (
    <RNView style={styles.row}>
      {glyph ? <Feather name={glyph} size={15} color={tint} style={styles.glyph} /> : null}
      <RNText style={[{ color: tint }, styles.word]} accessibilityLabel={[word, now.detail].filter(Boolean).join(', ')} accessibilityLiveRegion="polite" testID={testID}>
        {word}
        {now.detail ? <RNText style={{ color: Theme.textMuted }}>{` · ${now.detail}`}</RNText> : null}
      </RNText>
      {elapsed ? <RNText style={styles.elapsed} testID={`${testID}-elapsed`}>{elapsed}</RNText> : null}
      {at && !elapsed ? <RelativeTime timestamp={at} style={styles.elapsed} testID={`${testID}-at`} /> : null}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: 7, marginTop: -4, marginBottom: Spacing.sm },
  glyph: { marginTop: 3 },
  word: { flexShrink: 1, fontSize: 15, lineHeight: 21, fontWeight: '600', fontVariant: ['tabular-nums'] },
  elapsed: { fontSize: 13.5, lineHeight: 21, color: Theme.textMuted, fontVariant: ['tabular-nums'] },
}));
