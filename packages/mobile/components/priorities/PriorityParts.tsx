// What the phone's Priorities list (app/priorities.tsx), a priority's screen
// (app/priority/[id].tsx) and the Completed timeline share beside a
// priority's items (components/priorities/Items): the ten-day strip, the ⋯
// and the priority's menu, and "correction pending". The words and choices
// are lib/prioritiesList's; every press opens a native screen or runs web's
// write (lib/priorityWrites).
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import * as Haptics from 'expo-haptics';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { CODECAST_BASE_URL } from '@codecast/shared/entities';
import type { PriorityRow } from '@codecast/shared/contracts/priorities';
import { itemsOf } from '@codecast/web/lib/priorityList';
import { priorityHref } from '@codecast/web/lib/priorities';
import { priorityWrites } from '@codecast/web/lib/priorityWrites';
<<<<<<< ours
import { brainstormPrompt } from '@codecast/web/lib/priorityBrainstorm';
import { getUndoHistory, pushUndo, showUndoToast } from '@platform/engine';
import { branchesOf, type LinkLookups } from '@codecast/web/hooks/usePriorityModels';
import { lookup } from '@codecast/web/lib/liveEntities';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { SessionStatusMark, TaskStatusMark } from '@/components/marks';
import { MilestoneMark, usePriorityActs } from '@/components/priorities/MilestoneMark';
import { mobileEntityRoute } from '@/lib/linkRoutes';
||||||| base
import { branchesOf, type LinkLookups } from '@codecast/web/hooks/usePriorityModels';
import { lookup } from '@codecast/web/lib/liveEntities';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { SessionStatusMark, TaskStatusMark } from '@/components/marks';
import { MilestoneMark, usePriorityActs } from '@/components/priorities/MilestoneMark';
import { mobileEntityRoute } from '@/lib/linkRoutes';
=======
>>>>>>> theirs
import { appAlert, appPrompt, showActionSheet } from '@/lib/popups';
import { copyToClipboard } from '@/lib/clipboard';
<<<<<<< ours
import {
  age, connectedOf, dayBar, dayLabel, milestoneMenu, moveToItems, priorityMenu, sessionLabel, sessionMenu, sessionTargets, snoozeItems, workflowRef, type MenuUi,
} from '@/lib/prioritiesList';
import { openCompose } from '@/lib/compose';
||||||| base
import {
  age, connectedOf, dayBar, dayLabel, milestoneMenu, moveToItems, priorityMenu, sessionLabel, sessionMenu, sessionTargets, workflowRef, type MenuUi,
} from '@/lib/prioritiesList';
=======
import { dayBar, dayLabel, moveToItems, priorityMenu, type MenuUi } from '@/lib/prioritiesList';
>>>>>>> theirs

/** The owner's writes; a refusal puts the paint back and says the server's reason. */
export const writes = priorityWrites((message) => appAlert("Couldn't save that", message));

/** The owner's active priorities in the same workspace, in order: where a move, a merge or a session can go. */
export type OwnOf = (row: PriorityRow) => PriorityRow[];

// ── Ten days ────────────────────────────────────────────────────────────

/**
 * Ten days of typing as bars shaded by how much was typed, on one scale
 * (`peak`), today outlined. A list row's are thin; `page` spreads them across
 * the screen with the day under each.
 */
export function DayStrip({ counts, days, todayIndex, peak, page }: { counts: number[]; days: readonly string[]; todayIndex: number; peak: number; page?: boolean }) {
  const Theme = useTheme();
  const max = page ? 48 : 20;
  const total = counts.reduce((a, b) => a + b, 0);
  return (
    <RNView style={page ? styles.pageStrip : styles.listStrip} accessible accessibilityLabel={`${counts[todayIndex] ?? 0} messages today, ${total} in ${counts.length} days`} testID={page ? 'priority-days' : undefined}>
      {counts.map((c, i) => {
        const { height, opacity } = dayBar(c, peak, max);
        const today = i === todayIndex;
        const bar = (
          <RNView style={[styles.bar, { height, opacity }, { backgroundColor: c > 0 ? Theme.green : Theme.borderLight }, today && { borderWidth: 1, borderColor: Theme.green }]} />
        );
        if (!page) return <RNView key={days[i] ?? i} style={[styles.listDay, { height: max }]}>{bar}</RNView>;
        return (
          <RNView key={days[i] ?? i} style={styles.pageDay}>
            <RNView style={[styles.pageBarBox, { height: max }]}>{bar}</RNView>
            <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} numberOfLines={1} style={[styles.dayText, today && { color: Theme.text, fontWeight: '600' }]}>
              {dayLabel(days[i] ?? '', today)}
            </RNText>
          </RNView>
        );
      })}
    </RNView>
  );
}

// ── Menus ───────────────────────────────────────────────────────────────

/** A ⋯ button, 44pt, always shown: a finger has no hover to reveal it. */
export function More({ label, onPress, testID }: { label: string; onPress: () => void; testID: string }) {
  const Theme = useTheme();
  return (
    <TouchableOpacity onPress={onPress} style={styles.more} accessibilityRole="button" accessibilityLabel={label} testID={testID}>
      <Feather name="more-horizontal" size={16} color={Theme.textDim} />
    </TouchableOpacity>
  );
}

/** Brainstorm: the new-session composer, prefilled with web's prompt on the priority (or `pri-N/sK`). */
const brainstorm = (row: Pick<PriorityRow, 'short_id'>, stepKey?: string) => openCompose(brainstormPrompt(row, stepKey));

/** Hide a done or closed priority from the Completed timeline, with Undo on the undo bar (its screen's ⋯ shows it again later). */
function hideFromTimeline(row: Pick<PriorityRow, 'short_id'>) {
  const label = 'Hidden from the timeline';
  const set = (archived: boolean) => () => { writes.archive(row.short_id, archived); return { ok: true as const, applied: 1, skipped: 0 }; };
  set(true)();
  const id = pushUndo({ label, undo: set(false), redo: set(true) });
  if (getUndoHistory().head === id) showUndoToast(label);
}

const renamePrompt = (title: string, save: (next: string) => void) => appPrompt('Rename priority', {
  defaultValue: title,
  confirm: 'Rename',
  accepts: (t) => !!t.trim() && t.trim() !== title,
  onSubmit: (t) => { const next = t.trim(); if (next && next !== title) save(next); },
});

/** The priority's ⋯ as a sheet (lib/prioritiesList priorityMenu), each row's follow-up wired: `open` is left out on the priority's own screen. */
export function priorityMenuSheet(row: PriorityRow, own: OwnOf, open?: () => void): { title: string; items: ReturnType<typeof priorityMenu>['items'] } {
  const ownRows = own(row);
  const ui: MenuUi = {
    open,
    rename: () => renamePrompt(row.title, (next) => writes.renamePriority(row.short_id, next)),
    moveTo: () => showActionSheet('Move to', moveToItems(row, ownRows, writes)),
    snooze: () => showActionSheet('Snooze until', snoozeItems(row, writes, Date.now())),
    mergeInto: () => showActionSheet('Merge into', ownRows.filter((r) => r.short_id !== row.short_id).map((into) => ({
      label: `${into.rank ?? ''} ${into.title}`.trim(),
      onPress: () => {
        // As web's merge ledger counts it (controls mergeLedger): its items, and its sessions.
        const n = itemsOf(row).length;
        const s = row.session_count;
        appAlert('Merge priority?', `${row.title} ends and its ${n} ${n === 1 ? 'item' : 'items'} and ${s} ${s === 1 ? 'session' : 'sessions'} move into ${into.title}. There is no undo.`, [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Merge', style: 'destructive', onPress: () => writes.merge(row.short_id, into.short_id) },
        ]);
      },
    }))),
<<<<<<< ours
    hide: () => hideFromTimeline(row),
    brainstorm: () => brainstorm(row),
||||||| base
    correct: () => correctPrompt(row.title, (text) => writes.correct(row.short_id, text, null)),
=======
    correct: () => correctPrompt(row.title, (text) => writes.correct(row.short_id, text)),
>>>>>>> theirs
    copyLink: () => { void copyToClipboard(CODECAST_BASE_URL + priorityHref(row.short_id)); void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success); },
  };
  return priorityMenu(row, ownRows, writes, ui);
}

/** "correction pending": the person's correction waits for the next pass. */
export function PendingMark() {
  return <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.pending}>correction pending</RNText>;
}

<<<<<<< ours
// ── Milestones ──────────────────────────────────────────────────────────

/**
 * A priority's milestones. On the list, the ones web lib/priorityNav
 * listedMilestones lets through, in its order: Needs you and the open
 * critical ones, then polish while `show.polish`, then the done critical
 * ones while `show.done` (the Filter sheet's Show rows); the rest are not
 * drawn. On the priority's screen (`expand`), as on web's page: every
 * milestone in one list by state (milestonesByState), each open, its
 * sessions unfolded.
 */
export function Milestones({ model, now, lookups, own, expand = false, dim, show = SHOW_NONE }: {
  model: PriorityModel;
  now: number;
  lookups: LinkLookups;
  own: OwnOf;
  expand?: boolean;
  /** A milestone-state filter is on (the list's): milestones in none of these states are dimmed, still listed. */
  dim?: readonly MilestoneStateKind[];
  /** Which finished milestones the list shows (the viewer's priorities_view show_done and show_polish). */
  show?: MilestoneShow;
}) {
  if (expand) {
    return (
      <RNView testID={`priorities-milestones-${model.row.short_id}`}>
        {milestonesByState(model.milestones).map((m, i) => <MilestoneLine key={m.key} model={model} m={m} now={now} lookups={lookups} own={own} defaultOpen page first={i === 0} />)}
      </RNView>
    );
  }
  const line = (m: MilestoneModel) => {
    const el = <MilestoneLine key={m.key} model={model} m={m} now={now} lookups={lookups} own={own} defaultOpen={false} />;
    return dim && !dim.includes(m.state.kind) ? <RNView key={m.key} style={styles.dimmed} testID={`priorities-dimmed-${model.row.short_id}-${m.key}`}>{el}</RNView> : el;
  };
  return <RNView testID={`priorities-milestones-${model.row.short_id}`}>{listedMilestones(model, show).map(line)}</RNView>;
}

export function MilestoneLine({ model, m, now, lookups, own, defaultOpen, page = false, first = false, strike = false }: {
  model: PriorityModel;
  m: MilestoneModel;
  now: number;
  lookups: LinkLookups;
  own: OwnOf;
  defaultOpen: boolean;
  /** On the priority's screen: room above it (but the first), a polish one says so beside its title, and its sessions are not folded. */
  page?: boolean;
  first?: boolean;
  /** A done one reads finished, struck through as well as dimmed (the Completed timeline's). */
  strike?: boolean;
}) {
  const Theme = useTheme();
  const { row } = model;
  const { step } = m;
  const [open, setOpen] = useState(defaultOpen);
  const menu = () => showActionSheet(step.title, milestoneMenu(row, step, writes, {
    rename: () => renamePrompt(step.title, 'milestone', (next) => writes.renameStep(row.short_id, step.key, next)),
    drop: () => {
      const s = linkedCount(row, step.key);
      appAlert('Drop milestone?', `${step.title} leaves ${row.title}. Its ${s} linked ${s === 1 ? 'session stays' : 'sessions stay'} on the priority, and the pass never proposes it again. There is no undo.`, [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Drop', style: 'destructive', onPress: () => writes.dropStep(row.short_id, step.key) },
      ]);
    },
    brainstorm: () => brainstorm(row, step.key),
  }));

  return (
    <RNView testID={`priorities-milestone-${row.short_id}-${m.key}`} style={page && !first ? styles.pageLine : undefined}>
      {/* Each control is its own element (a pressable row would fold them into one for VoiceOver): the mark, the title (which opens the line), Looks done?, the ⋯. */}
      <RNView style={[styles.line, open && { backgroundColor: Theme.bgAlt }]}>
        <MilestoneMark row={row} m={m} />
        <TouchableOpacity
          onPress={() => setOpen((o) => !o)}
          activeOpacity={0.6}
          style={styles.lineOpener}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          testID={`priorities-line-${row.short_id}-${m.key}`}
        >
          <RNText
            style={[styles.lineTitle, step.done ? [styles.lineDone, strike && styles.lineStruck] : m.tier === 'polish' && { color: Theme.textMuted }]}
            numberOfLines={open ? undefined : 2}
          >
            {step.title}
          </RNText>
        </TouchableOpacity>
        {(m.looksDone || m.correctionPending || (page && m.tier === 'polish')) && (
          <RNView style={styles.marks}>
            {page && m.tier === 'polish' && <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.pending} testID={`priorities-polish-${m.key}`}>Polish</RNText>}
            {m.looksDone && row.mine && (
              <TouchableOpacity onPress={() => writes.setStepDone(row.short_id, step.key, true)} style={styles.looksDone} accessibilityRole="button" testID={`priorities-looks-done-${m.key}`}>
                <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.looksDoneText}>Looks done?</RNText>
              </TouchableOpacity>
            )}
            {m.correctionPending && <PendingMark />}
          </RNView>
        )}
        {row.mine && <More label={`More for ${step.title}`} onPress={menu} testID={`priorities-milestone-menu-${m.key}`} />}
      </RNView>
      {open && <Connected model={model} m={m} now={now} lookups={lookups} own={own} flat={page} />}
    </RNView>
  );
}

// ── An open milestone ───────────────────────────────────────────────────

/**
 * Everything an open milestone is connected to, grouped by kind under a
 * labelled count: Sessions (sorted the way the sidebar files them, closed
 * ones last: folded on the list, listed on the priority's screen (`flat`),
 * the shipped first), Tasks, Pull requests, Branches, Plans, Deploys. Each
 * row opens its native screen; the session's owner or the priority's fixes
 * its link from its ⋯.
 */
function Connected({ model, m, now, lookups, own, flat = false }: {
  model: PriorityModel;
  m: MilestoneModel;
  now: number;
  lookups: LinkLookups;
  own: OwnOf;
  flat?: boolean;
}) {
  const Theme = useTheme();
  const router = useRouter();
  const { openSession } = usePriorityActs();
  const [closedOpen, setClosedOpen] = useState(false);
  const { row } = model;
  const c = connectedOf(m);
  const branches = branchesOf(m, lookups);
  const deploys = lookups.deploysOf(m, row.workspace);
  const nSessions = c.live.length + c.closed.length + c.more;
  const empty = nSessions + c.tasks.length + c.prs.length + branches.length + c.plans.length + deploys.length === 0;
  // The session's owner or the priority's may unlink it; moving it between milestones needs both to be the viewer's.
  const sessionActions = (s: SessionLine) => sessionMenu(row, s, m.key, writes, {
    moveTo: () => {
      const targets = sessionTargets(row, own(row), m.key);
      if (targets.length === 0) return appAlert('No other milestone', 'None of your active priorities has another open milestone to move it to.');
      showActionSheet('Move to', targets.map(({ priority, step }: { priority: PriorityRow; step: PriorityStep }) => ({
        label: step.title,
        detail: priority.short_id === row.short_id ? undefined : `${priority.rank != null ? `#${priority.rank} ` : ''}${priority.title}`,
        onPress: () => writes.moveSession(s.short_id, row.short_id, priority.short_id, step.key),
      })));
    },
  });
  const session = (s: SessionLine) => {
    const items = sessionActions(s);
    return <SessionRow key={s.conversation_id} s={s} now={now} onPress={() => openSession(s)} menu={items ? () => showActionSheet(sessionLabel(s), items) : undefined} />;
  };
  return (
    <RNView style={styles.connected} testID={`priorities-connected-${m.key}`}>
      <Group label="Sessions" n={nSessions} kind="sessions">
        {c.live.map(session)}
        {flat && c.closed.map(session)}
        {!flat && c.closed.length > 0 && (
          <TouchableOpacity onPress={() => setClosedOpen((o) => !o)} style={styles.item} accessibilityRole="button" accessibilityState={{ expanded: closedOpen }} testID={`priorities-closed-${m.key}`}>
            <Feather name={closedOpen ? 'chevron-down' : 'chevron-right'} size={12} color={Theme.textDim} />
            <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.meta}>{c.closed.length} closed</RNText>
          </TouchableOpacity>
        )}
        {!flat && closedOpen && c.closed.map(session)}
        {c.more > 0 && (
          <RNView style={styles.item}>
            <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.meta}>+{c.more} older {c.more === 1 ? 'session' : 'sessions'}</RNText>
          </RNView>
        )}
      </Group>
      <Group label="Tasks" n={c.tasks.length} kind="tasks">{c.tasks.map((id) => <TaskRow key={id} id={id} />)}</Group>
      <Group label="Pull requests" n={c.prs.length} kind="prs">{c.prs.map((ref) => <PrRow key={ref} pr={ref} state={lookups.prState(ref)} />)}</Group>
      <Group label="Branches" n={branches.length} kind="branches">
        {branches.map((b) => (
          <Item key={b} icon={<Feather name={KIND_ICON.branch} size={13} color={Theme.textDim} />} title={<RNText style={[styles.itemTitle, codeFont, styles.branch]} numberOfLines={1}>{b}</RNText>} />
        ))}
      </Group>
      <Group label="Plans" n={c.plans.length} kind="plans">
        {c.plans.map(({ plan, partOf }) => (
          <Item
            key={plan.short_id}
            icon={<Feather name={KIND_ICON.plan} size={13} color={Theme.textDim} />}
            title={plan.title}
            meta={`${partOf ? 'part of · ' : ''}${plan.done}/${plan.total}`}
            onPress={() => router.push(`/plan/${plan.short_id}` as never)}
          />
        ))}
      </Group>
      <Group label="Deploys" n={deploys.length} kind="deploys">
        {deploys.map((d) => <DeployRow key={d.id} d={d} now={now} />)}
      </Group>
      {empty && <RNText style={[styles.meta, styles.nothing]}>Nothing connected yet</RNText>}
    </RNView>
  );
}

/** A group: its label and count, then its rows; nothing when it has none. */
function Group({ label, n, kind, children }: { label: string; n: number; kind: string; children: ReactNode }) {
  if (!n) return null;
  return (
    <RNView style={styles.group} testID={`priorities-group-${kind}`}>
      <RNView style={styles.groupHead}>
        <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.label}>{label.toUpperCase()}</RNText>
        <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.label, styles.labelCount]}>{n}</RNText>
      </RNView>
      {children}
    </RNView>
  );
}

/** A connected row, 44pt: its icon, its title (two lines at most) with what it is in a word under it, and the owner's ⋯ beside it. */
function Item({ icon, title, meta, onPress, menu, testID }: { icon: ReactNode; title: ReactNode; meta?: ReactNode; onPress?: () => void; menu?: ReactNode; testID?: string }) {
  const body = (
    <>
      <RNView style={styles.itemIcon}>{icon}</RNView>
      {/* A phone gives the title the row's width: its state and age go under it. */}
      <RNView style={styles.itemText}>
        {typeof title === 'string' ? <RNText style={styles.itemTitle} numberOfLines={2}>{title}</RNText> : title}
        {meta != null && <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.meta} numberOfLines={1}>{meta}</RNText>}
      </RNView>
    </>
  );
  return (
    <RNView style={styles.itemRow} testID={testID}>
      {onPress ? <TouchableOpacity style={styles.item} onPress={onPress} activeOpacity={0.6} accessibilityRole="link">{body}</TouchableOpacity> : <RNView style={styles.item}>{body}</RNView>}
      {menu}
    </RNView>
  );
}


function SessionRow({ s, now, onPress, menu }: { s: SessionLine; now: number; onPress: () => void; menu?: () => void }) {
  const Theme = useTheme();
  // A workflow step's title names its task or plan by id: read the store's title for it.
  const ref = workflowRef(s.title);
  const refTitle = useInboxStore((st) => (ref ? (lookup(ref.startsWith('pl-') ? (st as any).plans : st.tasks, ref)?.title as string | undefined) ?? '' : ''));
  const { mark, shipped } = sessionRowStatus(s);
  const asks = mark === 'needs_you';
  // Every row draws its inbox's mark; a workflow run says what it is with a small glyph beside its word (web Connected).
  return (
    <Item
      testID={`priorities-session-${s.short_id}`}
      icon={<SessionStatusMark status={mark} size={12} />}
      title={sessionLabel(s, () => refTitle || undefined)}
      meta={<>{s.workflow ? <><Feather name={KIND_ICON.workflow} size={11} color={Theme.textDim} accessibilityLabel="Workflow run" /> </> : null}<RNText style={asks ? { color: Theme.yellow, fontWeight: '600' } : undefined}>{shipped ? 'Shipped' : SESSION_STATUS[mark].word}</RNText> · {age(s.last_active_at, now)}</>}
      onPress={onPress}
      menu={menu ? <More label={`Fix the link to ${sessionLabel(s)}`} onPress={menu} testID={`priorities-session-menu-${s.short_id}`} /> : undefined}
    />
  );
}

/** A task in the app's task-status icons (components/TaskItem); dropped is struck through. */
function TaskRow({ id }: { id: string }) {
  const Theme = useTheme();
  const router = useRouter();
  const t = useInboxStore((st) => {
    const row = lookup(st.tasks, id);
    return row ? `${row.status ?? 'open'}\u0000${row.title ?? ''}` : '';
  });
  const [status, title] = t ? t.split('\u0000') : ['open', ''];
  const closed = status === 'done' || status === 'dropped';
  return (
    <Item
      testID={`priorities-task-${id}`}
      icon={<TaskStatusMark status={status} size={13} />}
      title={<RNText style={[styles.itemTitle, closed && { color: Theme.textDim }, status === 'dropped' && styles.struck]} numberOfLines={2}>{title || id}</RNText>}
      onPress={() => router.push(`/task/${id}` as never)}
    />
  );
}

/** A pull request's glyph and colour by state, here and in the legend. */
export const PR_LOOK = { open: { icon: 'git-pull-request', color: 'green' }, merged: { icon: 'git-merge', color: 'violet' }, closed: { icon: 'x-circle', color: 'red' } } as const;

/** A pull request: its number, its repository and state; it opens the phone's PR screen. */
function PrRow({ pr, state }: { pr: string; state?: string }) {
  const Theme = useTheme();
  const router = useRouter();
  const [repo, n] = pr.split('#');
  const st = state === 'merged' || state === 'closed' ? state : 'open';
  const route = mobileEntityRoute('pr', pr);
  return (
    <Item
      testID={`priorities-pr-${pr}`}
      icon={<Feather name={PR_LOOK[st].icon} size={13} color={Theme[PR_LOOK[st].color]} />}
      title={`#${n}`}
      meta={`${repo.split('/')[1] ?? repo} · ${st}`}
      onPress={route ? () => router.push(route as never) : undefined}
    />
  );
}

/**
 * A deploy's state, each its own shape so a grayscale screen tells them apart
 * (web's parts DeployMark): live the green deploy cloud, failed the sessions'
 * red error mark, still on its way a grey spinner.
 */
export function DeployMark({ status }: { status: string }) {
  const Theme = useTheme();
  if (status === 'failed') return <SessionStatusMark status="error" size={13} />;
  if (status === 'live') return <Feather name={KIND_ICON.deploy} size={13} color={Theme.green} />;
  return <Feather name="loader" size={13} color={Theme.textDim} />;
}

/** A deploy that shipped the milestone's work; it opens the phone's deploy screen. */
function DeployRow({ d, now }: { d: ReturnType<LinkLookups['deploysOf']>[number]; now: number }) {
  const router = useRouter();
  return (
    <Item
      icon={<DeployMark status={d.status} />}
      title={d.target}
      meta={`${d.status} · ${age(d.at, now)}`}
      onPress={() => router.push(`/deploy/${d.short_id}` as never)}
    />
  );
}

||||||| base
// ── Milestones ──────────────────────────────────────────────────────────

/**
 * A priority's milestones. On the list, the ones web lib/priorityNav
 * listedMilestones lets through, in its order: Needs you and the open
 * critical ones, then polish while `show.polish`, then the done critical
 * ones while `show.done` (the Filter sheet's Show rows); the rest are not
 * drawn. On the priority's screen (`expand`), as on web's page: every
 * milestone in one list by state (milestonesByState), each open, its
 * sessions unfolded.
 */
export function Milestones({ model, now, lookups, own, expand = false, dim, show = SHOW_NONE }: {
  model: PriorityModel;
  now: number;
  lookups: LinkLookups;
  own: OwnOf;
  expand?: boolean;
  /** A milestone-state filter is on (the list's): milestones in none of these states are dimmed, still listed. */
  dim?: readonly MilestoneStateKind[];
  /** Which finished milestones the list shows (the viewer's priorities_view show_done and show_polish). */
  show?: MilestoneShow;
}) {
  if (expand) {
    return (
      <RNView testID={`priorities-milestones-${model.row.short_id}`}>
        {milestonesByState(model.milestones).map((m, i) => <MilestoneLine key={m.key} model={model} m={m} now={now} lookups={lookups} own={own} defaultOpen page first={i === 0} />)}
      </RNView>
    );
  }
  const line = (m: MilestoneModel) => {
    const el = <MilestoneLine key={m.key} model={model} m={m} now={now} lookups={lookups} own={own} defaultOpen={false} />;
    return dim && !dim.includes(m.state.kind) ? <RNView key={m.key} style={styles.dimmed} testID={`priorities-dimmed-${model.row.short_id}-${m.key}`}>{el}</RNView> : el;
  };
  return <RNView testID={`priorities-milestones-${model.row.short_id}`}>{listedMilestones(model, show).map(line)}</RNView>;
}

export function MilestoneLine({ model, m, now, lookups, own, defaultOpen, page = false, first = false, strike = false }: {
  model: PriorityModel;
  m: MilestoneModel;
  now: number;
  lookups: LinkLookups;
  own: OwnOf;
  defaultOpen: boolean;
  /** On the priority's screen: room above it (but the first), a polish one says so beside its title, and its sessions are not folded. */
  page?: boolean;
  first?: boolean;
  /** A done one reads finished, struck through as well as dimmed (the Completed timeline's). */
  strike?: boolean;
}) {
  const Theme = useTheme();
  const { row } = model;
  const { step } = m;
  const [open, setOpen] = useState(defaultOpen);
  const menu = () => showActionSheet(step.title, milestoneMenu(row, step, writes, {
    rename: () => renamePrompt(step.title, 'milestone', (next) => writes.renameStep(row.short_id, step.key, next)),
    drop: () => {
      const s = linkedCount(row, step.key);
      appAlert('Drop milestone?', `${step.title} leaves ${row.title}. Its ${s} linked ${s === 1 ? 'session stays' : 'sessions stay'} on the priority, and the pass never proposes it again. There is no undo.`, [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Drop', style: 'destructive', onPress: () => writes.dropStep(row.short_id, step.key) },
      ]);
    },
    correct: () => correctPrompt(step.title, (text) => writes.correct(row.short_id, text, step.key)),
  }));

  return (
    <RNView testID={`priorities-milestone-${row.short_id}-${m.key}`} style={page && !first ? styles.pageLine : undefined}>
      {/* Each control is its own element (a pressable row would fold them into one for VoiceOver): the mark, the title (which opens the line), Looks done?, the ⋯. */}
      <RNView style={[styles.line, open && { backgroundColor: Theme.bgAlt }]}>
        <MilestoneMark row={row} m={m} />
        <TouchableOpacity
          onPress={() => setOpen((o) => !o)}
          activeOpacity={0.6}
          style={styles.lineOpener}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          testID={`priorities-line-${row.short_id}-${m.key}`}
        >
          <RNText
            style={[styles.lineTitle, step.done ? [styles.lineDone, strike && styles.lineStruck] : m.tier === 'polish' && { color: Theme.textMuted }]}
            numberOfLines={open ? undefined : 2}
          >
            {step.title}
          </RNText>
        </TouchableOpacity>
        {(m.looksDone || m.correctionPending || (page && m.tier === 'polish')) && (
          <RNView style={styles.marks}>
            {page && m.tier === 'polish' && <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.pending} testID={`priorities-polish-${m.key}`}>Polish</RNText>}
            {m.looksDone && row.mine && (
              <TouchableOpacity onPress={() => writes.setStepDone(row.short_id, step.key, true)} style={styles.looksDone} accessibilityRole="button" testID={`priorities-looks-done-${m.key}`}>
                <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.looksDoneText}>Looks done?</RNText>
              </TouchableOpacity>
            )}
            {m.correctionPending && <PendingMark />}
          </RNView>
        )}
        {row.mine && <More label={`More for ${step.title}`} onPress={menu} testID={`priorities-milestone-menu-${m.key}`} />}
      </RNView>
      {open && <Connected model={model} m={m} now={now} lookups={lookups} own={own} flat={page} />}
    </RNView>
  );
}

// ── An open milestone ───────────────────────────────────────────────────

/**
 * Everything an open milestone is connected to, grouped by kind under a
 * labelled count: Sessions (sorted the way the sidebar files them, closed
 * ones last: folded on the list, listed on the priority's screen (`flat`),
 * the shipped first), Tasks, Pull requests, Branches, Plans, Deploys. Each
 * row opens its native screen; the session's owner or the priority's fixes
 * its link from its ⋯.
 */
function Connected({ model, m, now, lookups, own, flat = false }: {
  model: PriorityModel;
  m: MilestoneModel;
  now: number;
  lookups: LinkLookups;
  own: OwnOf;
  flat?: boolean;
}) {
  const Theme = useTheme();
  const router = useRouter();
  const { openSession } = usePriorityActs();
  const [closedOpen, setClosedOpen] = useState(false);
  const { row } = model;
  const c = connectedOf(m);
  const branches = branchesOf(m, lookups);
  const deploys = lookups.deploysOf(m, row.workspace);
  const nSessions = c.live.length + c.closed.length + c.more;
  const empty = nSessions + c.tasks.length + c.prs.length + branches.length + c.plans.length + deploys.length === 0;
  // The session's owner or the priority's may unlink it; moving it between milestones needs both to be the viewer's.
  const sessionActions = (s: SessionLine) => sessionMenu(row, s, m.key, writes, {
    moveTo: () => {
      const targets = sessionTargets(row, own(row), m.key);
      if (targets.length === 0) return appAlert('No other milestone', 'None of your active priorities has another open milestone to move it to.');
      showActionSheet('Move to', targets.map(({ priority, step }: { priority: PriorityRow; step: PriorityStep }) => ({
        label: step.title,
        detail: priority.short_id === row.short_id ? undefined : `${priority.rank != null ? `#${priority.rank} ` : ''}${priority.title}`,
        onPress: () => writes.moveSession(s.short_id, row.short_id, priority.short_id, step.key),
      })));
    },
  });
  const session = (s: SessionLine) => {
    const items = sessionActions(s);
    return <SessionRow key={s.conversation_id} s={s} now={now} onPress={() => openSession(s)} menu={items ? () => showActionSheet(sessionLabel(s), items) : undefined} />;
  };
  return (
    <RNView style={styles.connected} testID={`priorities-connected-${m.key}`}>
      <Group label="Sessions" n={nSessions} kind="sessions">
        {c.live.map(session)}
        {flat && c.closed.map(session)}
        {!flat && c.closed.length > 0 && (
          <TouchableOpacity onPress={() => setClosedOpen((o) => !o)} style={styles.item} accessibilityRole="button" accessibilityState={{ expanded: closedOpen }} testID={`priorities-closed-${m.key}`}>
            <Feather name={closedOpen ? 'chevron-down' : 'chevron-right'} size={12} color={Theme.textDim} />
            <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.meta}>{c.closed.length} closed</RNText>
          </TouchableOpacity>
        )}
        {!flat && closedOpen && c.closed.map(session)}
        {c.more > 0 && (
          <RNView style={styles.item}>
            <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.meta}>+{c.more} older {c.more === 1 ? 'session' : 'sessions'}</RNText>
          </RNView>
        )}
      </Group>
      <Group label="Tasks" n={c.tasks.length} kind="tasks">{c.tasks.map((id) => <TaskRow key={id} id={id} />)}</Group>
      <Group label="Pull requests" n={c.prs.length} kind="prs">{c.prs.map((ref) => <PrRow key={ref} pr={ref} state={lookups.prState(ref)} />)}</Group>
      <Group label="Branches" n={branches.length} kind="branches">
        {branches.map((b) => (
          <Item key={b} icon={<Feather name={KIND_ICON.branch} size={13} color={Theme.textDim} />} title={<RNText style={[styles.itemTitle, codeFont, styles.branch]} numberOfLines={1}>{b}</RNText>} />
        ))}
      </Group>
      <Group label="Plans" n={c.plans.length} kind="plans">
        {c.plans.map(({ plan, partOf }) => (
          <Item
            key={plan.short_id}
            icon={<Feather name={KIND_ICON.plan} size={13} color={Theme.textDim} />}
            title={plan.title}
            meta={`${partOf ? 'part of · ' : ''}${plan.done}/${plan.total}`}
            onPress={() => router.push(`/plan/${plan.short_id}` as never)}
          />
        ))}
      </Group>
      <Group label="Deploys" n={deploys.length} kind="deploys">
        {deploys.map((d) => <DeployRow key={d.id} d={d} now={now} />)}
      </Group>
      {empty && <RNText style={[styles.meta, styles.nothing]}>Nothing connected yet</RNText>}
    </RNView>
  );
}

/** A group: its label and count, then its rows; nothing when it has none. */
function Group({ label, n, kind, children }: { label: string; n: number; kind: string; children: ReactNode }) {
  if (!n) return null;
  return (
    <RNView style={styles.group} testID={`priorities-group-${kind}`}>
      <RNView style={styles.groupHead}>
        <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.label}>{label.toUpperCase()}</RNText>
        <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.label, styles.labelCount]}>{n}</RNText>
      </RNView>
      {children}
    </RNView>
  );
}

/** A connected row, 44pt: its icon, its title (two lines at most) with what it is in a word under it, and the owner's ⋯ beside it. */
function Item({ icon, title, meta, onPress, menu, testID }: { icon: ReactNode; title: ReactNode; meta?: ReactNode; onPress?: () => void; menu?: ReactNode; testID?: string }) {
  const body = (
    <>
      <RNView style={styles.itemIcon}>{icon}</RNView>
      {/* A phone gives the title the row's width: its state and age go under it. */}
      <RNView style={styles.itemText}>
        {typeof title === 'string' ? <RNText style={styles.itemTitle} numberOfLines={2}>{title}</RNText> : title}
        {meta != null && <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.meta} numberOfLines={1}>{meta}</RNText>}
      </RNView>
    </>
  );
  return (
    <RNView style={styles.itemRow} testID={testID}>
      {onPress ? <TouchableOpacity style={styles.item} onPress={onPress} activeOpacity={0.6} accessibilityRole="link">{body}</TouchableOpacity> : <RNView style={styles.item}>{body}</RNView>}
      {menu}
    </RNView>
  );
}


function SessionRow({ s, now, onPress, menu }: { s: SessionLine; now: number; onPress: () => void; menu?: () => void }) {
  const Theme = useTheme();
  // A workflow step's title names its task or plan by id: read the store's title for it.
  const ref = workflowRef(s.title);
  const refTitle = useInboxStore((st) => (ref ? (lookup(ref.startsWith('pl-') ? (st as any).plans : st.tasks, ref)?.title as string | undefined) ?? '' : ''));
  const { mark, shipped } = sessionRowStatus(s);
  const asks = mark === 'needs_you';
  // Every row draws its inbox's mark; a workflow run says what it is with a small glyph beside its word (web Connected).
  return (
    <Item
      testID={`priorities-session-${s.short_id}`}
      icon={<SessionStatusMark status={mark} size={12} />}
      title={sessionLabel(s, () => refTitle || undefined)}
      meta={<>{s.workflow ? <><Feather name={KIND_ICON.workflow} size={11} color={Theme.textDim} accessibilityLabel="Workflow run" /> </> : null}<RNText style={asks ? { color: Theme.yellow, fontWeight: '600' } : undefined}>{shipped ? 'Shipped' : SESSION_STATUS[mark].word}</RNText> · {age(s.last_active_at, now)}</>}
      onPress={onPress}
      menu={menu ? <More label={`Fix the link to ${sessionLabel(s)}`} onPress={menu} testID={`priorities-session-menu-${s.short_id}`} /> : undefined}
    />
  );
}

/** A task in the app's task-status icons (components/TaskItem); dropped is struck through. */
function TaskRow({ id }: { id: string }) {
  const Theme = useTheme();
  const router = useRouter();
  const t = useInboxStore((st) => {
    const row = lookup(st.tasks, id);
    return row ? `${row.status ?? 'open'}\u0000${row.title ?? ''}` : '';
  });
  const [status, title] = t ? t.split('\u0000') : ['open', ''];
  const closed = status === 'done' || status === 'dropped';
  return (
    <Item
      testID={`priorities-task-${id}`}
      icon={<TaskStatusMark status={status} size={13} />}
      title={<RNText style={[styles.itemTitle, closed && { color: Theme.textDim }, status === 'dropped' && styles.struck]} numberOfLines={2}>{title || id}</RNText>}
      onPress={() => router.push(`/task/${id}` as never)}
    />
  );
}

/** A pull request's glyph and colour by state, here and in the legend. */
export const PR_LOOK = { open: { icon: 'git-pull-request', color: 'green' }, merged: { icon: 'git-merge', color: 'violet' }, closed: { icon: 'x-circle', color: 'red' } } as const;

/** A pull request: its number, its repository and state; it opens the phone's PR screen. */
function PrRow({ pr, state }: { pr: string; state?: string }) {
  const Theme = useTheme();
  const router = useRouter();
  const [repo, n] = pr.split('#');
  const st = state === 'merged' || state === 'closed' ? state : 'open';
  const route = mobileEntityRoute('pr', pr);
  return (
    <Item
      testID={`priorities-pr-${pr}`}
      icon={<Feather name={PR_LOOK[st].icon} size={13} color={Theme[PR_LOOK[st].color]} />}
      title={`#${n}`}
      meta={`${repo.split('/')[1] ?? repo} · ${st}`}
      onPress={route ? () => router.push(route as never) : undefined}
    />
  );
}

/**
 * A deploy's state, each its own shape so a grayscale screen tells them apart
 * (web's parts DeployMark): live the green deploy cloud, failed the sessions'
 * red error mark, still on its way a grey spinner.
 */
export function DeployMark({ status }: { status: string }) {
  const Theme = useTheme();
  if (status === 'failed') return <SessionStatusMark status="error" size={13} />;
  if (status === 'live') return <Feather name={KIND_ICON.deploy} size={13} color={Theme.green} />;
  return <Feather name="loader" size={13} color={Theme.textDim} />;
}

/** A deploy that shipped the milestone's work; it opens the phone's deploy screen. */
function DeployRow({ d, now }: { d: ReturnType<LinkLookups['deploysOf']>[number]; now: number }) {
  const router = useRouter();
  return (
    <Item
      icon={<DeployMark status={d.status} />}
      title={d.target}
      meta={`${d.status} · ${age(d.at, now)}`}
      onPress={() => router.push(`/deploy/${d.short_id}` as never)}
    />
  );
}

=======
>>>>>>> theirs
const styles = themedStyles((Theme) => StyleSheet.create({
  listStrip: { flexDirection: 'row', alignItems: 'flex-end', gap: 2 },
  listDay: { width: 6, justifyContent: 'flex-end' },
  pageStrip: { flexDirection: 'row', alignItems: 'flex-end', gap: 4 },
  pageDay: { flex: 1, alignItems: 'center', gap: 4 },
  pageBarBox: { alignSelf: 'stretch', justifyContent: 'flex-end' },
  bar: { borderRadius: 2, alignSelf: 'stretch' },
  // Wider than its column, centred on it, so "Today" stays on one line.
  dayText: { width: 44, textAlign: 'center', fontSize: 10, color: Theme.textDim, fontVariant: ['tabular-nums'] },
  more: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  pending: { fontSize: 11.5, color: Theme.textDim },
}));
