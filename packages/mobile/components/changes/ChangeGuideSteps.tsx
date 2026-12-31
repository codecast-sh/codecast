// The author's walk through a change (the task's change guide, docs/architecture/changes.md CH12): its steps in the
// author's order, each with where it is, why it is there, and that piece of the diff. A pass is several authors' work,
// so no one task's guide speaks for it.
import { useMemo } from 'react';
import { StyleSheet, View as RNView } from 'react-native';
import { parsePatch } from '@codecast/convex/convex/fileChanges/patchParser';
import { stepLocation, type ChangeGuideStep } from '@codecast/shared/contracts/changeGuide';
import { useSyncTaskEvidence, useTaskEvidence } from '@codecast/web/hooks/useSyncTaskEvidence';
import { useT } from '@codecast/web/hooks/useI18n';
import { isPass } from '@codecast/web/lib/changes/page';
import type { CodeChangeView } from '@codecast/web/lib/changes/record';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { codeFont } from '@/constants/fonts';
import { FileDiffCards } from '@/components/CastDiff';
import { MarkdownContent } from '@/components/MarkdownRenderer';

export function ChangeGuideSteps({ change }: { change: CodeChangeView }) {
  useTheme();
  const task = isPass(change) ? null : change.task_id;
  useSyncTaskEvidence(task);
  const guide = useTaskEvidence(task)?.change_guide;
  if (!guide?.steps?.length) return null;
  return (
    <RNView style={styles.guide} testID="change-guide">
      {guide.summary ? <MarkdownContent text={guide.summary} baseStyle={styles.words} /> : null}
      {guide.steps.map((step, i) => <Step key={`${i}:${step.file}`} step={step} n={i + 1} />)}
    </RNView>
  );
}

/** The line range at the end of a place stays on one line: a word joiner either side of its dash. */
const oneRange = (place: string) => place.replace(/-(\d+)$/, '\u2060-\u2060$1');

function Step({ step, n }: { step: ChangeGuideStep; n: number }) {
  useTheme();
  const t = useT();
  const files = useMemo(() => (step.hunk ? [{ path: step.file, hunks: parsePatch(step.hunk).hunks }] : []), [step.file, step.hunk]);
  return (
    <RNView style={styles.step} testID="change-guide-step">
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.n}>{n}</RNText>
      <RNView style={styles.body}>
        <RNText style={styles.title}>{step.title}</RNText>
        <RNText style={styles.place} numberOfLines={4}>{oneRange(stepLocation(step))}</RNText>
        {step.why ? <MarkdownContent text={step.why} baseStyle={styles.words} /> : null}
        {files.length ? <FileDiffCards files={files} folded /> : null}
        {step.truncated ? <RNText style={styles.cut}>{t('Cut to fit; the full change is in the diff.')}</RNText> : null}
      </RNView>
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  guide: { gap: Spacing.md, marginBottom: Spacing.lg },
  step: { flexDirection: 'row', gap: 10 },
  n: { width: 18, fontSize: 13, lineHeight: 20, fontWeight: '600', color: Theme.textMuted, textAlign: 'right', fontVariant: ['tabular-nums'] },
  body: { flex: 1, minWidth: 0, gap: 4 },
  title: { fontSize: 14.5, lineHeight: 20, fontWeight: '600', color: Theme.text },
  place: { ...codeFont, fontSize: 12, lineHeight: 17, color: Theme.textMuted },
  words: { fontSize: 14, lineHeight: 20, color: Theme.text },
  cut: { fontSize: 12, color: Theme.textMuted },
}));
