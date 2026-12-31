// A change opened from its public link by someone who may not read the change itself (docs/architecture/changes.md CH14):
// its title and summary, the five stages with when it reached them, and where it stands. Nothing else is sent.
import { ScrollView, StyleSheet, View as RNView } from 'react-native';
import Feather from '@/components/glyphs/Feather';
import { STAGE_STANDS, type ChangeTone, type LifecycleNow, type StageState } from '@codecast/shared/changeLifecycle';
import type { SharedCodeChange } from '@codecast/shared/contracts/codeChange';
import { useT } from '@codecast/web/hooks/useI18n';
import { sharedMoments } from '@codecast/web/lib/changes/sharedMoments';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { NOW_GLYPH } from '@/components/ChangeText';
import { changeColor } from '@/lib/changeColor';
import { CollapsibleBody } from '@/components/CollapsibleBody';
import { MarkdownContent } from '@/components/MarkdownRenderer';
import { objectStyles } from '@/components/objects/ObjectParts';
import { ChangeKind } from './ChangeKind';
import { ChangeStands } from './ChangeNow';

const day = (at: number) => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function SharedChange({ change }: { change: SharedCodeChange }) {
  const Theme = useTheme();
  const t = useT();
  const now = change.now as LifecycleNow;
  const tint = changeColor(Theme, now.tone as ChangeTone);
  const moments = sharedMoments(change);
  return (
    <ScrollView style={objectStyles.container} contentContainerStyle={objectStyles.content} testID="shared-change">
      <RNView style={styles.kind}><ChangeKind /></RNView>
      <RNText style={objectStyles.title} accessibilityRole="header">{change.title}</RNText>
      <RNView style={styles.now}><ChangeStands now={now} testID="shared-change-now" /></RNView>
      {change.summary ? <RNView style={objectStyles.section} testID="shared-change-summary"><CollapsibleBody fadeColor={Theme.bg} height={360}><MarkdownContent text={change.summary} baseStyle={styles.words} /></CollapsibleBody></RNView> : null}
      <RNView style={objectStyles.list}>
        {change.stages.map((s) => {
          const state = s.state as StageState;
          const isNow = s.id === now.stage;
          const color = isNow ? tint : state === 'done' ? Theme.text : Theme.textMuted0;
          const glyph = NOW_GLYPH[state];
          const at = moments.filter((m) => m.stage === s.id);
          // What a stage with no time is, as the server words it; under a stage of the same name, a time needs no label.
          const note = s.note ? t(s.note) : null;
          const says = isNow ? t(now.word) : note ? null : STAGE_STANDS[state] ? t(STAGE_STANDS[state]!) : null;
          const times = at.map((m) => ({ key: m.label, words: m.label === s.label ? day(m.at) : `${t(m.label)} ${day(m.at)}` }));
          return (
            <RNView key={s.id} style={styles.stage} accessible accessibilityLabel={[t(s.label), says, note, ...times.map((x) => x.words)].filter(Boolean).join(', ')} testID={`shared-stage-${s.id}`}>
              <RNView style={styles.node}>{glyph ? <Feather name={glyph} size={14} color={color} /> : <Feather name="circle" size={12} color={Theme.textDim} />}</RNView>
              <RNText style={[styles.name, { color }]}>{t(s.label)}</RNText>
              <RNView style={styles.times}>{note ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.time}>{note}</RNText> : null}{times.map((x) => <RNText key={x.key} maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.time}>{x.words}</RNText>)}</RNView>
            </RNView>
          );
        })}
      </RNView>
    </ScrollView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  kind: { flexDirection: 'row', marginBottom: 6 },
  now: { marginBottom: Spacing.sm },
  words: { fontSize: 15, lineHeight: 22, color: Theme.text },
  stage: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 46, paddingHorizontal: Spacing.md, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.bgHighlight },
  node: { width: 16, alignItems: 'center' },
  name: { fontSize: 14.5, fontWeight: '600' },
  times: { flex: 1, alignItems: 'flex-end', gap: 2 },
  time: { fontSize: 12.5, color: Theme.textMuted, fontVariant: ['tabular-nums'] },
}));
