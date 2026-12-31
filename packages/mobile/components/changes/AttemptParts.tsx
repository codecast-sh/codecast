// What went on in a stage of a change (docs/architecture/changes.md CH12): the attempt and the stations it went through,
// the other attempts, and the notes written there.
import type { ComponentProps } from 'react';
import { View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import Feather from '@/components/glyphs/Feather';
import type { CodeChangeNote, CodeChangeRun } from '@codecast/shared/contracts/codeChange';
import { changeLifecycle, changeRunFacts, type ChangeRunFacts } from '@codecast/shared/changeLifecycle';
import { useT } from '@codecast/web/hooks/useI18n';
import { seen } from '@codecast/web/lib/changes/page';
import type { ReportStep } from '@codecast/web/lib/line/runReport';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, useTheme, type Palette } from '@/constants/Theme';
import { openLink } from '@/lib/links';
import { changeColor } from '@/lib/changeColor';
import { EntityKindIcon } from '@/components/marks';
import { RelativeTime } from '@/components/RelativeTime';
import { CollapsibleBody } from '@/components/CollapsibleBody';
import { MarkdownContent } from '@/components/MarkdownRenderer';
import { StageGroup, StageLine, stageStyles } from './StageLine';

type FeatherName = ComponentProps<typeof Feather>['name'];

const STEP_MARK: Record<ReportStep['state'], { icon: FeatherName; tone: keyof Palette }> = {
  done: { icon: 'check', tone: 'textMuted' },
  failed: { icon: 'x', tone: 'red' },
  live: { icon: 'disc', tone: 'yellow' },
  waiting: { icon: 'pause', tone: 'yellow' },
  noted: { icon: 'corner-down-right', tone: 'textDim' },
  nothing: { icon: 'minus', tone: 'textDim' },
  unknown: { icon: 'help-circle', tone: 'textDim' },
};

/** The stations an attempt went through in this stage, each with its one line; one with a session or a card opens it. Who stopped it is the now's to say. */
export function Steps({ steps }: { steps: ReadonlyArray<ReportStep> }) {
  const Theme = useTheme();
  return (
    <>
      {steps.map((s) => {
        const m = STEP_MARK[s.state];
        return (
          <StageLine
            key={s.id}
            mark={<Feather name={m.icon} size={13} color={Theme[m.tone] as string} />}
            title={s.label}
            under={s.result && s.result !== s.label && !/^Cancelled by user\b/.test(s.result) ? s.result : null}
            meta={s.visits && s.visits > 1 ? `×${s.visits}` : undefined}
            onPress={s.href ? () => void openLink(s.href!) : undefined}
            testID={`change-station-${s.id}`}
          />
        );
      })}
    </>
  );
}

/** How an attempt was left, or where it is, in the lifecycle's word for it; null when it says nothing of its change. */
function attemptNow(run: CodeChangeRun, facts: ChangeRunFacts | null) {
  return facts ? changeLifecycle({ vehicle: { kind: 'branch', name: run.branch ?? '' }, run: facts }).now : null;
}

/**
 * One attempt: a run of a flow, how it stands and when it started. It opens the run. `facts`: what the change's head reads
 * of it, for the attempt that speaks for the change, so the two never give one run two words.
 */
export function Attempt({ run, facts = changeRunFacts(run), title, testID }: { run: CodeChangeRun; facts?: ChangeRunFacts | null; title: string; testID: string }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  const n = attemptNow(run, facts);
  return (
    <StageLine
      mark={<EntityKindIcon type="flow" size={13} color={Theme.textMuted} />}
      title={title}
      says={n ? t(n.word) : null}
      at={run.created_at}
      meta={(
        <RNView style={stageStyles.metaRow}>
          {n ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[stageStyles.lineMeta, { color: changeColor(Theme, n.tone) }]} numberOfLines={1}>{t(n.word)}</RNText> : null}
          <RelativeTime timestamp={run.created_at} style={stageStyles.lineMeta} />
        </RNView>
      )}
      onPress={() => router.push(`/run/${run._id}` as never)}
      testID={testID}
    />
  );
}

/** The change's other attempts, newest first, under their count. `only`: no other attempt is drawn, so these are all of them. One the reader may not see says only whether it goes on. */
export function OtherAttempts({ runs, hidden, only }: { runs: CodeChangeRun[]; hidden: ReadonlyArray<{ live: boolean }>; only: boolean }) {
  const Theme = useTheme();
  const t = useT();
  return (
    <StageGroup title={only ? t('Attempts') : t('Other attempts')} count={String(runs.length + hidden.length)} testID="change-attempts">
      {runs.map((r) => <Attempt key={r._id} run={r} title={t('Attempt')} testID={`change-attempt-${r._id}`} />)}
      {hidden.map((r, i) => <StageLine key={i} mark={<Feather name="lock" size={12} color={Theme.textDim} />} title={r.live ? t('A private attempt, still going') : t('A private attempt, ended')} testID={`change-private-run-${r.live ? 'live' : 'ended'}`} />)}
    </StageGroup>
  );
}

const NOTE_ICON: Record<CodeChangeNote['kind'], FeatherName> = { review: 'eye', blocker: 'alert-triangle', progress: 'activity', note: 'message-square' };

/** Notes and blockers, newest first, each from the session or the person that wrote it. */
export function Notes({ notes }: { notes: CodeChangeNote[] }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  return (
    <>
      {notes.map((n) => {
        const session = seen(n.session);
        const from = session ? session.title || session.short_id || t('a session') : n.session ? t('Private session') : n.author;
        return (
          <RNView key={n._id} style={stageStyles.block} testID={`change-note-${n.kind}`}>
            <RNView style={stageStyles.mark}><Feather name={NOTE_ICON[n.kind]} size={13} color={n.kind === 'blocker' ? Theme.orange : Theme.textMuted} /></RNView>
            <RNView style={stageStyles.blockBody}>
              <CollapsibleBody fadeColor={Theme.bg} height={160}><MarkdownContent text={n.text} baseStyle={stageStyles.noteText} /></CollapsibleBody>
              <RNView style={stageStyles.noteFrom}>
                {from ? (
                  <RNText
                    style={[stageStyles.place, session && { color: Theme.blue }]}
                    numberOfLines={1}
                    onPress={session ? () => router.push(`/session/${session.conversation_id}` as never) : undefined}
                    accessibilityRole={session ? 'link' : undefined}
                  >{from}</RNText>
                ) : null}
                <RelativeTime timestamp={n.created_at} style={stageStyles.place} />
              </RNView>
            </RNView>
          </RNView>
        );
      })}
    </>
  );
}
