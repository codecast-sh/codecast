// A change's five stages down the screen (docs/architecture/changes.md CH12): each is a press that opens what happened
// there under it, and only the one that holds the now starts open. Check has the attempt's stations, the pull request's
// checks and the review's findings; Land the landing and its card; Deploy and Live each target. A note sits in the stage
// it was written in. What belongs where is the web page's own reading (web lib/changes/page).
import { useMemo, useState, type ReactNode } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import FontAwesome from '@/components/glyphs/FontAwesome';
import Feather from '@/components/glyphs/Feather';
import { type CodeChangeDecision, type CodeChangePull } from '@codecast/shared/contracts/codeChange';
import { STAGE_STANDS, sentence, type ChangeRunFacts, type ChangeRunReader, type ChangeStageId, type Lifecycle } from '@codecast/shared/changeLifecycle';
import type { TranslateFn } from '@codecast/shared/i18n';
import { useT } from '@codecast/web/hooks/useI18n';
import type { ChangeRunRead } from '@codecast/web/hooks/useChangeRun';
import { attemptsOf, cardElsewhere, commitsOf, lineFor, notesByStage, openStage, seen, settledCard, stageOfAttempt, stationsByStage } from '@codecast/web/lib/changes/page';
import { codeChangeFacts, type CodeChangeView } from '@codecast/web/lib/changes/record';
import { foldChecks, type PrCheck } from '@codecast/web/lib/prView';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, Spacing, themedStyles, useTheme, type Palette } from '@/constants/Theme';
import { RelativeTime } from '@/components/RelativeTime';
import { NOW_GLYPH } from '@/components/ChangeText';
import { changeColor } from '@/lib/changeColor';
import { sameReason, shortSha } from '@/lib/changeScreen';
import { Attempt, Notes, OtherAttempts, Steps } from './AttemptParts';
import { Checks, Findings, findingOver, Reviews } from './CheckParts';
import { runningRows } from '@/lib/changeStanding';
import { RunningNow, Targets } from './DeployParts';
import { StageLine, stageStyles } from './StageLine';

type Track = { change: CodeChangeView; lifecycle: Lifecycle; read: ChangeRunRead };
/** `speaks`: what the run that speaks for the change says of it, as the head reads it. */
type Held = Track & { speaks: ChangeRunFacts | undefined };

/** Somebody else's open card, in the stage it holds: this reader's own leads the screen. */
function cardPart({ change, lifecycle, read }: Held, stage: ChangeStageId, t: TranslateFn, open: (route: string) => void, Theme: Palette): ReactNode[] {
  const card = cardElsewhere(change, read.ask, lifecycle.now);
  if (card?.stage !== stage) return [];
  const own = seen<CodeChangeDecision>(change.decision);
  const question = read.ask?.id === card.id ? read.ask.question : own?._id === card.id ? own.question : null;
  return [<StageLine key="asked" mark={<Feather name="help-circle" size={13} color={Theme.textMuted} />} title={question ?? t('Decision')} onPress={() => open(`/decisions/${card.id}`)} testID="change-card" />];
}

/** The landing: its commits, and the card a person answered. */
function landParts({ change }: Held, t: TranslateFn, open: (route: string) => void, Theme: Palette): ReactNode[] {
  const parts: ReactNode[] = [];
  if (change.landed_at) {
    for (const c of commitsOf(change)) {
      parts.push(<StageLine key={c.sha} mark={<Feather name="git-commit" size={13} color={Theme.textMuted} />} title={c.subject ?? shortSha(c.sha)} says={c.subject ? shortSha(c.sha) : null} meta={c.subject ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={stageStyles.sha}>{shortSha(c.sha)}</RNText> : undefined} onPress={change.repository ? () => open(`/commit/${change.repository}/${c.sha}`) : undefined} testID="change-commit" />);
    }
  }
  const settled = settledCard(change);
  if (settled) parts.push(<StageLine key="settled" mark={<Feather name="check-circle" size={13} color={Theme.textMuted} />} title={t('Answered card')} onPress={() => open(`/decisions/${settled}`)} testID="change-card-answered" />);
  return parts;
}

/** Check and Land: the attempt that speaks for the change and its stations, then what stands in the way first. */
function runParts({ change, lifecycle, read, speaks: facts }: Held, stage: 'check' | 'land', t: TranslateFn): ReactNode[] {
  const parts: ReactNode[] = [];
  const { speaks, older, unseen } = attemptsOf(change);
  // Once the change is past this stage its glyph says how it went, and a run still waiting further on is not "landing" here.
  const order = lifecycle.stages.map((s) => s.id);
  const past = order.indexOf(lifecycle.now.stage) > order.indexOf(stage);
  if (speaks && stageOfAttempt(speaks) === stage) parts.push(<Attempt key="attempt" run={speaks} facts={past ? null : facts} title={older.length || unseen.length ? t('Latest attempt') : t('Attempt')} testID="change-attempt" />);
  const steps = stationsByStage(read.steps, !!change.reach?.targets.length)[stage];
  if (steps.length) parts.push(<Steps key="steps" steps={steps} />);
  if (stage === 'check') {
    const pr = seen<CodeChangePull>(change.pr);
    const fold = foldChecks(pr?.checks as PrCheck[] | undefined);
    const findings = change.findings ?? [];
    const checks = pr && fold.total ? <Checks key="checks" pr={pr} /> : null;
    const found = findings.length ? <Findings key="findings" findings={findings} /> : null;
    // Findings lead only while they are what holds it: the checks are not failing and one is still open.
    if (pr?.reviews?.length) parts.push(<Reviews key="reviews" reviews={pr.reviews} />);
    const pair = !fold.failed && findings.some((f) => !findingOver(f)) ? [found, checks] : [checks, found];
    parts.push(...pair.filter(Boolean));
  }
  const notes = notesByStage(change)[stage];
  if (notes.length) parts.push(<Notes key="notes" notes={notes} />);
  const here = older.filter((r) => stageOfAttempt(r) === stage);
  const hidden = stage === 'check' ? unseen : [];
  if (here.length || hidden.length) parts.push(<OtherAttempts key="older" runs={here} hidden={hidden} only={!speaks} />);
  return parts;
}

/** What a stage holds, as the parts that have something in them. */
function partsOf(held: Held, stage: ChangeStageId, t: TranslateFn, open: (route: string) => void, Theme: Palette): ReactNode[] {
  const { change, read } = held;
  const asked = cardPart(held, stage, t, open, Theme);
  if (stage === 'check') return [...asked, ...runParts(held, stage, t)];
  if (stage === 'land') return [...asked, ...landParts(held, t, open, Theme), ...runParts(held, stage, t)];
  const parts = asked;
  if (stage === 'work' && change.started_at) parts.push(<RNView key="started" style={styles.startedRow}><RNText style={styles.stageLine}>{t('Started')}</RNText><RelativeTime timestamp={change.started_at} style={styles.stageLine} /></RNView>);
  if (stage === 'deploy' && change.reach?.targets.length) parts.push(<Targets key="targets" change={change} />);
  const stations = stage === 'deploy' ? stationsByStage(read.steps, !!change.reach?.targets.length).deploy : [];
  if (stations.length) parts.push(<Steps key="steps" steps={stations} />);
  const running = stage === 'live' ? runningRows(change) : [];
  if (running.length) parts.push(<RunningNow key="running" rows={running} />);
  const notes = notesByStage(change)[stage];
  if (notes.length) parts.push(<Notes key="notes" notes={notes} />);
  return parts;
}

export function ChangeStages({ change, lifecycle, read, reader }: Track & { /** Who looks, as the head reads it. */ reader: ChangeRunReader }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  const speaks = useMemo(() => codeChangeFacts(change, { ...reader, ...read.said }, { spoken: read.spoken }).run ?? undefined, [change, reader, read.said, read.spoken]);
  const held: Held = { change, lifecycle, read, speaks };
  const n = lifecycle.now;
  // What a person opened or closed stands; the rest follows the now as it moves on.
  const [pressed, setPressed] = useState<Partial<Record<ChangeStageId, boolean>>>({});
  const first = openStage(lifecycle);
  return (
    <RNView style={styles.track} testID="change-stages">
      {lifecycle.stages.map((s, i) => {
        const isNow = s.id === n.stage;
        const parts = partsOf(held, s.id, t, (r) => router.push(r as never), Theme);
        const line = lineFor(s, change, n);
        // A station that gave the same reason says it beside its own name.
        const said = !!line && s.id !== 'work' && s.id !== 'live' && stationsByStage(read.steps, !!change.reach?.targets.length)[s.id].some((x) => sameReason(x.result, line));
        // One with nothing past its state, which its glyph and its name's tone say, has nothing to open.
        const holds = parts.length > 0 || !!line;
        const open = holds && (pressed[s.id] ?? s.id === first);
        const live = n.tone === 'green';
        const tint = isNow ? changeColor(Theme, n.tone) : s.state === 'done' ? (live ? Theme.green : Theme.textMuted) : Theme.textDim;
        const glyph = NOW_GLYPH[s.state];
        const says = isNow ? t(n.word) : STAGE_STANDS[s.state] ? t(STAGE_STANDS[s.state]!) : null;
        return (
          <RNView key={s.id} testID={`change-stage-${s.id}`}>
            <TouchableOpacity
              style={[styles.stage, i > 0 && styles.rule]}
              onPress={() => setPressed((p) => ({ ...p, [s.id]: !open }))}
              disabled={!holds}
              activeOpacity={0.6}
              accessibilityRole="button"
              accessibilityLabel={[t(s.label), says, s.short].filter(Boolean).join(', ')}
              accessibilityState={holds ? { expanded: open } : { disabled: true }}
              testID={`change-stage-press-${s.id}`}
            >
              <RNView style={styles.node}>
                {glyph ? <Feather name={glyph} size={14} color={tint} /> : <Feather name="circle" size={12} color={Theme.textDim} style={styles.ahead} />}
              </RNView>
              <RNText style={[styles.stageName, { color: isNow ? tint : s.state === 'done' ? Theme.text : Theme.textMuted0 }]}>{t(s.label)}</RNText>
              {s.short ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.short} numberOfLines={1}>{s.short}</RNText> : <RNView style={styles.gap} />}
              {holds ? <FontAwesome name={open ? 'angle-up' : 'angle-down'} size={14} color={Theme.textDim} /> : null}
            </TouchableOpacity>
            {open ? (
              <RNView style={styles.detail} testID={`change-stage-detail-${s.id}`}>
                {line && !said ? <RNText style={styles.stageLine}>{sentence(line)}</RNText> : null}
                {parts}
              </RNView>
            ) : null}
          </RNView>
        );
      })}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  track: { borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.borderLight, overflow: 'hidden', marginBottom: Spacing.xl },
  stage: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 46, paddingHorizontal: Spacing.md },
  rule: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: Theme.borderLight },
  node: { width: 16, alignItems: 'center' },
  ahead: { opacity: 0.6 },
  stageName: { fontSize: 14.5, fontWeight: '600' },
  short: { flex: 1, textAlign: 'right', fontSize: 12.5, color: Theme.textMuted, fontVariant: ['tabular-nums'] },
  gap: { flex: 1 },
  detail: { paddingLeft: Spacing.md + 26, paddingRight: Spacing.md, paddingBottom: Spacing.md, gap: 2 },
  stageLine: { fontSize: 13, lineHeight: 19, color: Theme.textMuted, paddingBottom: 4 },
  startedRow: { flexDirection: 'row', gap: 5 },
}));
