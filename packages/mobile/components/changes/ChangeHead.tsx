// The top of a change (docs/architecture/changes.md CH12): where its code is, what it is called, where it stands with
// the one thing to do about it, what a later change did to it, and the task it is for. The web's ChangeHead with the
// phone's parts.
import type { ReactNode } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import Feather from '@/components/glyphs/Feather';
import { vehicleName, type Lifecycle } from '@codecast/shared/changeLifecycle';
import { isPrivateLink, type CodeChangePull } from '@codecast/shared/contracts/codeChange';
import { splitAtEntityRefs } from '@codecast/shared/entities';
import { useChangeAct } from '@codecast/web/hooks/useChangeAct';
import type { ChangeRunRead } from '@codecast/web/hooks/useChangeRun';
import { useT } from '@codecast/web/hooks/useI18n';
import { LATER_WORD, laterOf, nextOf, seen, settledTime } from '@codecast/web/lib/changes/page';
import type { CodeChangeView } from '@codecast/web/lib/changes/record';
import { changeVehicle } from '@codecast/web/lib/changes/reference';
import { MONO_VEHICLE, VEHICLE_GLYPH } from '@codecast/web/lib/changes/vehicleGlyph';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { codeFont } from '@/constants/fonts';
import { WebIcon } from '@/components/marks';
import { EntityPill } from '@/components/EntityPill';
import { ActionButton, objectStyles } from '@/components/objects/ObjectParts';
import { ResumeAtAction } from '@/components/session/ResumeAtAction';
import { shortSha } from '@/lib/changeScreen';
import { mobileRouteForUrl } from '@/lib/linkRoutes';
import { openAppRoute } from '@/lib/links';
import { MergePress, ReviewPress, useCanReview } from '@/components/pr/PullActs';
import { ChangeKind } from './ChangeKind';
import { ChangeStands } from './ChangeNow';
import { ChangeTaskRow } from './ChangeTaskRow';
import { DeployPresses } from './DeployPresses';
import { EditableWords } from './EditableWords';
import { MainPress } from './MainPress';
import { ShipAgainPress } from './ShipAgainPress';
import { refused } from './refused';

type Head = { change: CodeChangeView; lifecycle: Lifecycle | null; read: ChangeRunRead; /** The card this reader answers, drawn under the head. */ card: string | null; /** Its own read stands. */ live: boolean };

export function ChangeHead({ change, lifecycle, read, card, live }: Head) {
  const t = useT();
  return (
    <RNView>
      <Where change={change} />
      <EditableWords value={change.title} label={t('Edit the title')} style={objectStyles.title} onSave={(title) => { useInboxStore.getState().updateCodeChange(change.short_id, { title }).catch(refused); }} testID="change-title-edit">
        {(edit) => (
          <RNText style={objectStyles.title} onPress={edit} suppressHighlighting accessibilityRole="header" accessibilityHint={t('Edit the title')} testID="change-title">{change.title}</RNText>
        )}
      </EditableWords>
      {lifecycle ? (
        <>
          <ChangeStands now={nextOf(change) ? { ...lifecycle.now, detail: null } : lifecycle.now} at={settledTime(change, lifecycle.now)?.at} testID="change-now" />
          <Next change={change} />
          <Later change={change} />
          {change.closed_note?.trim() ? <RNText style={styles.later} testID="change-closed-note">{change.closed_note.trim()}</RNText> : null}
          <ChangeAct change={change} lifecycle={lifecycle} read={read} card={card} live={live} />
        </>
      ) : null}
      <ChangeTaskRow change={change} />
    </RNView>
  );
}

/**
 * That it is a change, its repository, then the pull request, branch or commit its code is on. A pull request and a
 * commit open; a pull request the reader may not see is its number and a lock. The number stands before the branch, whose
 * name is the one that may need a line of its own.
 */
function Where({ change }: { change: CodeChangeView }) {
  const at = change.repository;
  const v = changeVehicle(change);
  const hidden = !!change.pr && isPrivateLink(change.pr);
  const pull = v?.kind === 'pr' ? v.number : v?.kind === 'branch' ? v.pr ?? null : null;
  return (
    <RNView style={styles.where} testID="change-where">
      <ChangeKind />
      {at ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.whereText} numberOfLines={1}>{at}</RNText> : null}
      {pull ? <Vehicle kind="pr" name={`#${pull}`} locked={hidden} route={at && !hidden ? `/pr/${at}/${pull}` : null} /> : null}
      {v && v.kind !== 'pr' ? <Vehicle kind={v.kind} name={vehicleName(v)} route={at && v.kind === 'commit' ? `/commit/${at}/${v.sha}` : null} /> : null}
    </RNView>
  );
}

function Vehicle({ kind, name, route, locked }: { kind: Lifecycle['vehicle']['kind']; name: string; route: string | null; /** It is there, and not this reader's to open. */ locked?: boolean }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  const body = (
    <>
      <WebIcon icon={VEHICLE_GLYPH[kind]} size={12} color={route ? Theme.blue : Theme.textMuted} />
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.whereText, MONO_VEHICLE[kind] && codeFont, route ? { color: Theme.blue } : null]} numberOfLines={1}>{name}</RNText>
      {locked ? <Feather name="lock" size={11} color={Theme.textDim} accessibilityLabel={t('private')} testID={`change-vehicle-${kind}-private`} /> : null}
    </>
  );
  return route
    ? <TouchableOpacity style={styles.vehicle} onPress={() => router.push(route as never)} hitSlop={{ top: 12, bottom: 12, left: 4, right: 8 }} activeOpacity={0.6} accessibilityRole="link" testID={`change-vehicle-${kind}`}>{body}</TouchableOpacity>
    : <RNView style={styles.vehicle} testID={`change-vehicle-${kind}`}>{body}</RNView>;
}

/** What happens next to one whose run stopped, opening the session that has it. */
function Next({ change }: { change: CodeChangeView }) {
  const Theme = useTheme();
  const router = useRouter();
  const next = nextOf(change);
  if (!next) return null;
  const { session } = next;
  return (
    <RNText style={styles.later} onPress={session ? () => router.push(`/session/${session.conversation_id}` as never) : undefined} accessibilityRole={session ? 'link' : undefined} testID="change-next">
      {session ? <RNText style={{ color: Theme.blue }}>{next.why}</RNText> : splitAtEntityRefs(next.why).map((part, i) => (typeof part === 'string' ? part : <EntityPill key={i} shortId={part.id} />))}
    </RNText>
  );
}

/** What a later change did to it, each opening that change, or its commit where no change holds it. */
function Later({ change }: { change: CodeChangeView }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  return (
    <>
      {laterOf(change).map((l, i) => {
        const by = l.change && !isPrivateLink(l.change) ? l.change : null;
        const name = by ? `${by.short_id} ${by.title}` : l.change ? t('a private change') : l.sha ? shortSha(l.sha) : t('a later change');
        const route = by ? `/change/${by.short_id}` : !l.change && l.sha && change.repository ? `/commit/${change.repository}/${l.sha}` : null;
        return (
          <RNText key={`${l.kind}-${i}`} style={styles.later} numberOfLines={2} onPress={route ? () => router.push(route as never) : undefined} accessibilityRole={route ? 'link' : undefined} testID={`change-later-${l.kind}`}>
            {t(LATER_WORD[l.kind])} <RNText style={route ? { color: Theme.blue } : null}>{name}</RNText>
          </RNText>
        );
      })}
    </>
  );
}

/** What the page's own reads say of its deploys has its own presses here (DeployPresses, MainPress). */
const OWN_PRESSES = { elsewhere: null, redMain: null };

/**
 * The now's one action, by the web's own rule (hooks/useChangeAct): a change offers the same thing on both. Its deploy
 * and main's red commit have the phone's presses, and a review it waits for is given here.
 */
function ChangeAct({ change, lifecycle, read, card, live }: Head & { lifecycle: Lifecycle }) {
  const t = useT();
  const { now } = lifecycle;
  const act = useChangeAct({ change, now, read, deploys: OWN_PRESSES, card, live });
  if (now.action === 'press_deploy') return <DeployPresses change={change} live={live} />;
  if (now.action === 'main_run') return <MainPress change={change} />;
  switch (act?.kind) {
    case 'resume':
      return <RNView style={styles.act}><ResumeAtAction runId={act.run} resume={act.resume} /></RNView>;
    case 'ship_again':
      return <ShipAgainPress flow={act.flow} conversationId={act.writer.conversation_id} change={change.short_id} testID="change-act-again" confirmTestID="change-ship-again-confirm" />;
    case 'merge':
      return <MergePress key={act.pr._id} pr={act.pr} held={<ActLink bare route={`/pr/${act.pr.repository}/${act.pr.number}`} kind="pull" label={t('Open #{number}', { number: act.pr.number })} />} />;
    case 'link': {
      const pr = act.act === 'pull' && live && now.stage === 'check' && now.state === 'you' ? seen<CodeChangePull>(change.pr) : null;
      const route = mobileRouteForUrl(act.href);
      const link = route ? <ActLink route={route} kind={act.act} label={act.label} /> : null;
      return pr ? <ReviewAct pr={pr} otherwise={link} /> : link;
    }
    default:
      return null;
  }
}

/** The review its pull request waits for, by someone GitHub takes one from; for its author, `otherwise`. */
function ReviewAct({ pr, otherwise }: { pr: CodeChangePull; otherwise: ReactNode }) {
  return useCanReview(pr) ? <ReviewPress key={pr._id} pr={pr} /> : otherwise;
}

/** `bare`: it sits in a row of its caller's. */
function ActLink({ route, kind, label, bare }: { route: string; kind: string; label: string; bare?: boolean }): ReactNode {
  const Theme = useTheme();
  const router = useRouter();
  const button = <ActionButton icon="arrow-right" label={label} color={Theme.blue} filled onPress={() => openAppRoute(router, route)} testID={`change-act-${kind}`} />;
  return bare ? button : <RNView style={objectStyles.verbs}>{button}</RNView>;
}

const styles = themedStyles((Theme) => StyleSheet.create({
  where: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 10, rowGap: 2, marginBottom: 6 },
  vehicle: { flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 1 },
  whereText: { fontSize: 12.5, color: Theme.textMuted, flexShrink: 1 },
  later: { fontSize: 13.5, lineHeight: 20, color: Theme.textMuted, paddingVertical: 4, marginBottom: 4 },
  act: { marginTop: -2, marginBottom: Spacing.lg },
}));
