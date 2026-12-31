import React from 'react';
import { StyleSheet, unstable_TextAncestorContext } from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { useStoredQuery } from '@codecast/web/hooks/useStoredQuery';
import { entityRead, ID_TYPE_QUERY } from '@codecast/web/lib/entityReads';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { findEntityInStore, entityTypeInStore } from '@codecast/web/lib/liveEntities';
import { useSyncOrgProposal } from '@codecast/web/hooks/useSyncOrgProposals';
import { usePriorityDetail, useSyncPriorityDetail } from '@codecast/web/hooks/usePriorityDetail';
import { useRouter } from 'expo-router';
import { Theme, useTheme, type Palette } from '@/constants/Theme';
import { mixColor, solColor, webColor } from '@/lib/solColor';
import { EntityKindIcon, TaskStatusMark, WebIcon } from '@/components/marks';
import { ACCENT, DECISION_STATE, TYPE_ICON } from '@codecast/web/lib/entityCardAccent';
import { deployLook } from '@codecast/web/lib/deploys/deployLook';
import { isConvexId, isEntityId, entityTypeFromId, entityReferenceLabel, parseCallRef, callRefLabelSuffix, parseProposalChangeRef, proposalChangeLabelSuffix, parseReplayRef, replayRefLabelSuffix, type EntityType } from '@codecast/shared/entities';
import { mobileEntityRoute } from '@/lib/linkRoutes';
import { openLink } from '@/lib/links';
import { replayTitle } from '@codecast/web/components/ops/opsModel';
import { identityLine, identityRowOf } from '@codecast/web/lib/sessionIdentity';
import { useIdentityPrefs } from '@codecast/web/hooks/useIdentityPrefs';
import { MobileIdentityFace } from '@/components/identity';
import { useMessageLongPress } from '@/components/MessageLongPress';
import { deployTitle } from '@codecast/web/lib/line/deployWords';
import { repoObjectTitle } from '@codecast/web/lib/repoObjects';
import { deployPillElapsed, deployPillState, deployPillSuffix, deployTone, runRefKey, type DeployTone } from '@codecast/web/lib/deploys/deployPill';
import { usePrFace, useRefLifecycle } from '@codecast/web/hooks/useRefLifecycle';
import { useChangeReference } from '@codecast/web/hooks/useChangeReference';
import type { ChangeReference } from '@codecast/web/lib/changes/reference';
import { accentVar } from '@codecast/web/lib/externalEvents';
import { ChangeWords, NBSP, PILL_GLYPH } from '@/components/ChangeText';
import { PriorityPillMarks } from '@/components/priorities/PriorityPillMarks';
import { useNowWhen } from '@codecast/web/hooks/useCoarseNow';


// Detection comes from the shared mention vocabulary, the same tables web reads
// (packages/shared/entities). Mobile used to keep its own copy of the id regex
// and prefix table; they drifted — triggers ("tr-…") were added to the
// vocabulary and mobile silently kept rendering them as plain text.
export { isEntityId };

const TYPE_LABEL: Record<EntityType, string> = {
  task: 'Task',
  plan: 'Plan',
  session: 'Session',
  doc: 'Doc',
  project: 'Project',
  initiative: 'Initiative',
  proposal: 'Proposal',
  trigger: 'Trigger',
  decision: 'Decision',
  pr: 'Pull request',
  commit: 'Commit',
  call: 'Call',
  source: 'Source',
  replay: 'Replay',
  issue: 'Issue',
  metric: 'Metric',
  deploy: 'Deploy',
  role: 'Role',
  person: 'Person',
  secret: 'Secret',
  flow: 'Flow',
  priority: 'Priority',
  change: 'Change',
};

// The pill's glyph is web's (components/marks): a kind's glyph and accent
// (lib/entityCardAccent), a task's status disc, a decision's state, a pull
// request's state (lib/prStateGlyph) and a deploy's (lib/deploys/deployLook).
export const toneColor = (t: Palette, tone: DeployTone) =>
  ({ green: t.green, yellow: t.yellow, red: t.red, orange: t.orange, muted: t.textMuted, dim: t.textDim })[tone];

/**
 * Mobile twin of web's EntityIdPill: an object reference (jx… session, ct- task,
 * pl- plan, doc convex id) rendered as a colored, tappable pill. Sessions and
 * docs resolve their title server-side so the pill reads as the object's name,
 * not a bare id. It is text of the line it stands in: that line's face and size,
 * in its kind's colour, with no block behind it, since a block behind text that
 * wraps breaks into ragged pieces. Outside a text it sets its own small size.
 * Tap navigates to the object's screen.
 */
export function EntityPill({ shortId, type: typeProp, id: idProp, fallback, to, neutral = false }: {
  shortId?: string;
  type?: EntityType;
  id?: string;
  fallback?: React.ReactNode;
  /** The link the pill was drawn from, when it carries more than the id (a
   *  share token): the tap opens through it, so the token reaches the screen. */
  to?: string;
  /** A reference nothing asks to act on (a Sleeping row's wait): grey, its
   *  kind's colour, status glyph and change track all in the line's ink. */
  neutral?: boolean;
}) {
  const Theme = useTheme();
  const inText = React.useContext(unstable_TextAncestorContext);
  const router = useRouter();
  const messageLongPress = useMessageLongPress();
  const rawId = (idProp ?? shortId ?? '').trim();
  const looksConvex = isConvexId(rawId);
  // A full Convex id carries no type prefix (docs have no short id at all), so
  // resolve its table server-side; prefix detection is for short ids only.
  // The store usually holds the row already, which names the type on the first
  // frame; the server resolves only ids this phone has never seen.
  const storeType = React.useMemo(
    () => (!typeProp && looksConvex ? entityTypeInStore(useInboxStore.getState(), rawId) : undefined),
    [typeProp, looksConvex, rawId],
  );
  const resolvedType = useStoredQuery(ID_TYPE_QUERY, !typeProp && looksConvex && !storeType ? { id: rawId } : 'skip').data;
  const type: EntityType | null = typeProp ?? (looksConvex ? storeType ?? resolvedType ?? null : entityTypeFromId(rawId));
  const isSession = type === 'session';
  const prefs = useIdentityPrefs();

  // The pill reads as the object's title (the session/doc branches also need
  // the Convex _id, since mobile routes can't resolve short ids). Local-first,
  // same rule as web: the client usually already holds this row, so the title
  // paints on the FIRST frame. Read once and non-reactively (getState,
  // not a subscription): a pill must not re-render on the churn of a collection
  // with thousands of rows. A row the store already names needs no server read;
  // only an id this phone has never cached asks.
  const seed = React.useMemo(
    () => (type ? findEntityInStore(useInboxStore.getState(), type, rawId) : undefined),
    [type, rawId],
  ) as any;
  const named = !!(seed && (seed.title || seed.display_title || seed.name));
  // One query per reference, the same one web asks (web/lib/entityReads); its
  // answer is kept in the store, so a reference this phone resolved once
  // paints its name on the first frame from then on. A deploy's state is the
  // point of its pill, so it reads live whatever the store holds.
  const callRef = type === 'call' ? parseCallRef(rawId) : null;
  const replayRef = type === 'replay' ? parseReplayRef(rawId) : null;
  const read = type && (!named || type === 'deploy') ? entityRead(type, rawId) : null;
  const answer = useStoredQuery(read?.query ?? ID_TYPE_QUERY, (read?.args ?? 'skip') as any, { keep: !seed });

  // A proposal (`op-N`, or one change `op-N#k`) is store-fed, as on the web:
  // the feeder syncs its row and changes, and the pill reads the row's title back.
  const proposalRef = type === 'proposal' && !named ? parseProposalChangeRef(rawId)?.proposal ?? rawId : null;
  useSyncOrgProposal(proposalRef);
  const proposal = useInboxStore((s) => (proposalRef ? findEntityInStore(s, 'proposal', rawId) : undefined));

  // A priority (`pri-N`) is store-fed the same way: priorities.show into
  // priorityDetails, laid over the workspace list's row. A refusal reads as
  // no access, whatever the store held.
  const priorityFeed = useSyncPriorityDetail(type === 'priority' && !named ? rawId : null);
  const priorityRow = usePriorityDetail(type === 'priority' ? rawId : null);
  const priorityRefused = type === 'priority' && priorityFeed.refused;
  const priority = priorityRefused ? null : priorityRow;

  // A code change (`chg-N`) is store-fed too, its facts live: the pill's track says where it stands, as the web's does.
  const codeChangeRef = type === 'change' ? rawId : null;
  const codeChange = useChangeReference(codeChangeRef, true);
  const changeRefused = type === 'change' && codeChange.refused;

  const served: any = type === 'change' ? codeChange.change : type === 'priority' ? priority : type === 'proposal' ? proposal : read ? (answer.live ? answer.data : seed ?? answer.data) : undefined;

  const entity: any = priorityRefused || changeRefused ? null : served ?? seed;
  const deployState = type === 'deploy' && entity ? deployPillState(entity) : null;
  const ticks = deployState === 'waiting' || deployState === 'going_out';
  const now = useNowWhen((t) => (ticks ? deployPillElapsed(entity, t) ?? '' : ''), 15_000);
  // A commit says where it stands as its change: the web's track and glyph (changes.md CH4).
  const refChange = useRefLifecycle(type === 'commit' ? type : null, entity);
  const change: ChangeReference | null = type === 'change' ? (entity ? codeChange.at : null) : refChange && { draws: 'track', lifecycle: refChange };
  // A pull request's glyph is its state: open, draft, merged or closed.
  // A pull request wears the face its web pill and chips wear (lib/prStateGlyph).
  const prFace = usePrFace(type === 'pr' ? entity : null);

  // Unknown id shape, a Convex id resolving to no entity table, or the
  // transient state while resolveIdType is in flight.
  if (!type) return fallback !== undefined ? <>{fallback}</> : <RNText>{rawId}</RNText>;
  // A GitHub Actions run is a deploy only once codecast says so; until then, and for every CI run, it stays its link.
  if (type === 'deploy' && !entity && runRefKey(rawId)) return <>{fallback}</>;

  const color = neutral ? Theme.textMuted : deployState ? toneColor(Theme, deployTone(entity, Date.now())) : webColor(ACCENT[type].text, Theme);

  // One label rule for every type, shared with web: the pill reads as the
  // object's NAME.
  const resolvedTitle: string | undefined =
    (type === 'trigger' ? entity?.display_title : undefined) || (type === 'replay' ? replayTitle(entity) : undefined) || (deployState ? deployTitle(entity) : undefined) || ((type === 'commit' || type === 'pr') && entity ? repoObjectTitle(type, entity) : undefined) || entity?.title || entity?.display_title || entity?.name;
  // One change of a proposal (`op-55#3`) reads as the proposal's name and the
  // change's number. A proposal this phone does not hold has no name, so the
  // pill shows the reference as written, which already carries the number.
  const refLabel = entityReferenceLabel({
    title: resolvedTitle,
    shortId: entity?.short_id,
    rawId,
    typeLabel: TYPE_LABEL[type],
  }) + (entity ? callRefLabelSuffix(callRef) + replayRefLabelSuffix(replayRef) : '') + proposalChangeLabelSuffix(type === 'proposal' && entity ? parseProposalChangeRef(rawId) : null)
    // A priority reads as its title and how many critical tasks are done.
    + (type === 'priority' && entity?.counts?.critical_total ? ` ${entity.counts.critical_done}/${entity.counts.critical_total}` : '');
  // A session that wears a character or a role is named as that person, the
  // same rule as the web pill: its face in place of the glyph, its name as the
  // label. A session nobody personified reads exactly as it did before.
  const identityRow = isSession && entity?._id ? identityRowOf(entity) : null;
  const label = (identityRow && identityLine(identityRow, refLabel, prefs).name) || refLabel;

  // A call keeps the whole reference, so the screen opens at the moment or
  // the lines it names, not at the top of the call.
  const targetId = isSession || type === 'doc'
    ? entity?._id ?? (looksConvex ? rawId : null)
    : type === 'call' || type === 'proposal' || type === 'replay'
      ? rawId
      : entity?.short_id ?? rawId;
  // The type → screen table is shared with the link opener and the deep-link
  // handler (lib/links).
  const route = targetId ? mobileEntityRoute(type, targetId) : null;

  return (
    <RNText
      style={[styles.pill, !inText && styles.alone, { color }, prFace?.settled && styles.settled]}
      accessibilityLabel={deployState ? `${label}, ${deployPillSuffix(entity, now)}` : prFace ? `${label}, ${prFace.phrase}` : type === 'priority' && entity ? [label, entity.owner, entity.rank != null ? `rank ${entity.rank}` : null].filter(Boolean).join(', ') : undefined}
      onPress={to ? () => void openLink(to) : route ? () => router.push(route as any) : undefined}
      onLongPress={messageLongPress ? () => messageLongPress([{ label: 'Copy ID', text: entity?.short_id ?? rawId }]) : undefined}
      suppressHighlighting
    >
      {type === 'task' ? (
        <TaskStatusMark status={entity?.status} size={PILL_GLYPH} color={neutral ? Theme.textDim : undefined} />
      ) : type === 'decision' ? (
        <WebIcon icon={(DECISION_STATE[entity?.status ?? 'pending'] ?? DECISION_STATE.pending).icon} color={color} size={PILL_GLYPH} />
      ) : prFace ? (
        <WebIcon icon={prFace.Pr} color={color} size={PILL_GLYPH} />
      ) : deployState ? (
        (() => {
          const look = deployLook(entity, Date.now());
          // A failure wears web's heavier stroke; a replaced deploy fades.
          return <WebIcon icon={look.Icon} color={deployState === 'replaced' ? mixColor(color, 50, Theme.bg) : color} size={PILL_GLYPH} strokeWidth={deployState === 'failed' ? 3 : undefined} />;
        })()
      ) : type === 'priority' && entity ? (
        <PriorityPillMarks row={entity} />
      ) : (
        <MobileIdentityFace row={identityRow} size={12} fallback={<EntityKindIcon type={type} size={PILL_GLYPH} color={color} />} />
      )}
      {isSession && entity?.status === 'active' && <RNText style={{ color: neutral ? Theme.textDim : Theme.greenBright, fontSize: 8 }}>{NBSP}●</RNText>}
      {/* So the icon never strands on the previous line when the pill wraps */}
      {NBSP}{label}
      {/* The glyph and tone carry a deploy's state; only how long one still waits or goes out follows its name. */}
      {ticks && `${NBSP}${deployPillElapsed(entity, now) ?? ''}`}
      {prFace?.After && <>{NBSP}<WebIcon icon={prFace.After} color={neutral ? Theme.textDim : solColor(accentVar(prFace.accent), Theme)} size={PILL_GLYPH} /></>}
      {change && <ChangeWords at={neutral ? { ...change, lifecycle: { ...change.lifecycle, now: { ...change.lifecycle.now, tone: 'muted' } } } : change} />}
    </RNText>
  );
}

const styles = StyleSheet.create({
  pill: { fontWeight: '500' },
  alone: { fontSize: 13 },
  // A settled pull request dims, as on the web.
  settled: { opacity: 0.6 },
});
