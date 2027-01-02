// What Check found (docs/architecture/changes.md CH12): the pull request's checks and the review's findings, each under
// its heading and its count, the ones that need someone first.
import { useState } from 'react';
import { TouchableOpacity, View as RNView } from 'react-native';
import FontAwesome from '@/components/glyphs/FontAwesome';
import Feather from '@/components/glyphs/Feather';
import { checkLabel } from '@codecast/shared/contracts';
import type { CodeChangeFinding, CodeChangePull, CodeChangeReview } from '@codecast/shared/contracts/codeChange';
import { useT } from '@codecast/web/hooks/useI18n';
import { usePullRequestDetail, useSyncPullRequestDetail } from '@codecast/web/hooks/useSyncTimeline';
import { accentVar } from '@codecast/web/lib/externalEvents';
import { REVIEW_SAYS } from '@codecast/web/lib/changes/page';
import { CHECK_OUTCOME_ACCENT, checkOutcome, compareChecks, foldChecks, type PrCheck } from '@codecast/web/lib/prView';
import { Text as RNText } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { solColor } from '@/lib/solColor';
import { openLink } from '@/lib/links';
import { CollapsibleBody } from '@/components/CollapsibleBody';
import { MarkdownContent } from '@/components/MarkdownRenderer';
import { StageGroup, StageLine, stageStyles } from './StageLine';

const OUTCOME_GLYPH = { passed: 'check', failed: 'x', pending: 'clock' } as const;

function Check({ c }: { c: PrCheck }) {
  const Theme = useTheme();
  const outcome = checkOutcome(c);
  const tint = solColor(accentVar(CHECK_OUTCOME_ACCENT[outcome]), Theme);
  return (
    <StageLine
      mark={<Feather name={OUTCOME_GLYPH[outcome as keyof typeof OUTCOME_GLYPH] ?? 'minus'} size={13} color={tint} />}
      title={checkLabel(c)}
      meta={(c.conclusion || c.status || '').replace(/_/g, ' ')}
      metaColor={tint}
      onPress={c.url ? () => void openLink(c.url!) : undefined}
      testID="change-check"
    />
  );
}

/** Every check that has not passed, then the passed ones behind their count. The pull request's own read has their links. */
export function Checks({ pr }: { pr: CodeChangePull }) {
  useSyncPullRequestDetail(pr._id);
  const checks = (usePullRequestDetail(pr._id)?.checks ?? pr.checks ?? []) as unknown as PrCheck[];
  const Theme = useTheme();
  const t = useT();
  const [open, setOpen] = useState(false);
  const sorted = [...checks].sort(compareChecks);
  const passed = sorted.filter((c) => checkOutcome(c) === 'passed');
  const passedWords = t('{count, plural, one {# passed} other {# passed}}', { count: passed.length });
  const fold = foldChecks(checks);
  const count = [fold.failed ? t('{count} failed', { count: fold.failed }) : null, t('{passed} of {total} passed', { passed: fold.passed, total: fold.total })].filter(Boolean).join(' · ');
  return (
    <StageGroup title={t('Checks')} count={count} testID="change-checks">
      {sorted.filter((c) => checkOutcome(c) !== 'passed').map((c, i) => <Check key={`${checkLabel(c)}-${i}`} c={c} />)}
      {passed.length ? (
        <TouchableOpacity style={stageStyles.line} onPress={() => setOpen((o) => !o)} activeOpacity={0.6} accessibilityRole="button" accessibilityLabel={passedWords} accessibilityState={{ expanded: open }} testID="change-checks-passed">
          <RNView style={stageStyles.mark}><Feather name="check" size={13} color={solColor(accentVar(CHECK_OUTCOME_ACCENT.passed), Theme)} /></RNView>
          <RNText style={[stageStyles.lineTitle, { flex: 1, color: Theme.textMuted }]}>{passedWords}</RNText>
          <FontAwesome name={open ? 'angle-up' : 'angle-down'} size={14} color={Theme.textDim} />
        </TouchableOpacity>
      ) : null}
      {open ? passed.map((c, i) => <Check key={`${checkLabel(c)}-${i}`} c={c} />) : null}
    </StageGroup>
  );
}

const REVIEW_GLYPH = { approved: 'check', changes_requested: 'corner-down-left' } as const;

/** What people's reviews on the pull request say, the ones that ask for changes first. */
export function Reviews({ reviews }: { reviews: CodeChangeReview[] }) {
  const Theme = useTheme();
  const t = useT();
  return (
    <StageGroup title={t('Reviews')} testID="change-reviews">
      {reviews.map((r) => (
        <TouchableOpacity key={r._id} style={stageStyles.block} disabled={!r.url} onPress={() => void openLink(r.url!)} activeOpacity={0.6} accessibilityRole={r.url ? 'link' : undefined} testID={`change-review-${r.state}`}>
          <RNView style={stageStyles.mark}><Feather name={REVIEW_GLYPH[r.state]} size={13} color={r.state === 'approved' ? Theme.green : Theme.orange} /></RNView>
          <RNView style={stageStyles.blockBody}>
            <RNText style={stageStyles.lineTitle}>{t(REVIEW_SAYS[r.state].words)}</RNText>
            {r.text ? <CollapsibleBody fadeColor={Theme.bg} height={120}><MarkdownContent text={r.text} baseStyle={stageStyles.noteText} /></CollapsibleBody> : null}
            <RNText style={stageStyles.place} numberOfLines={1}>{r.by}</RNText>
          </RNView>
        </TouchableOpacity>
      ))}
    </StageGroup>
  );
}

export const findingOver = (f: CodeChangeFinding): boolean => f.resolved || !!f.disposition;

/** What the review found, the open ones first. */
export function Findings({ findings }: { findings: CodeChangeFinding[] }) {
  const Theme = useTheme();
  const t = useT();
  const open = findings.filter((f) => !findingOver(f)).length;
  return (
    <StageGroup title={t('Findings')} count={open ? t('{count} open', { count: open }) : String(findings.length)} testID="change-findings">
      {[...findings].sort((a, b) => Number(findingOver(a)) - Number(findingOver(b)) || a.created_at - b.created_at).map((f) => {
        const over = findingOver(f);
        const place = [f.severity ? t(f.severity) : null, f.file_path ? `${f.file_path}${f.line_number ? `:${f.line_number}` : ''}` : null, over ? t(f.disposition ?? 'resolved') : null].filter(Boolean).join(' · ');
        return (
          <RNView key={f._id} style={stageStyles.block} testID={`change-finding-${over ? 'over' : 'open'}`}>
            <RNView style={stageStyles.mark}><Feather name={over ? 'check-circle' : 'circle'} size={13} color={over ? Theme.textDim : Theme.orange} /></RNView>
            <RNView style={stageStyles.blockBody}>
              <CollapsibleBody fadeColor={Theme.bg} height={120}><MarkdownContent text={f.content} baseStyle={over ? stageStyles.overText : stageStyles.noteText} /></CollapsibleBody>
              {place ? <RNText style={stageStyles.place} numberOfLines={1}>{place}</RNText> : null}
            </RNView>
          </RNView>
        );
      })}
    </StageGroup>
  );
}
