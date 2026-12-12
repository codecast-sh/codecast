// The phone's priorities (app/priorities.tsx, app/priority/[id].tsx) cannot
// load under bun (React Native), so what they show and what their presses do
// are tested here, over the same models the screens build (web
// lib/priorityList buildModels).
import { describe, expect, it } from 'bun:test';
import { buildModels, lastDays, milestonesByState, sessionRowMark, sessionRowStatus } from '@codecast/web/lib/priorityList';
import { milestoneStartHref, type PriorityWrites } from '@codecast/web/lib/priorities';
import { parseComposeLink } from '@codecast/web/lib/composeLink';
import { buildSections, itemRows, pageControls, sectionItems } from '@codecast/web/lib/prioritySections';
import { DEFAULT_FILTERS, facetCounts, kindsOfModels, pageRows, peopleOf } from '@codecast/web/lib/priorityFilters';
import { completedTimeline } from '@codecast/web/lib/priorityTimeline';
import { listedMilestones } from '@codecast/web/lib/priorityNav';
import {
  CLEAR_ALL_FILTERS, completedBar, filterSheetSections, timelineMilestones, faceWords, hiddenByFiltersText, prefAfter, sortSheet, viewOfPref,
  age, connectedOf, dayBar, dayLabel, groupBySheet, milestoneMark, toggleHidden, viewOptionsSheet, workflowRef, milestoneMenu, moveToItems, priorityMenu, rowBadge, snoozeItems, standingOf, sessionLabel, sessionMenu, sessionTargets, startCompose,
} from './prioritiesList';
import { showCounts } from '@codecast/web/lib/priorityNav';
import { linkedCreateArgs, openCompose, useCompose } from './compose';

const NOW = Date.now();
const HOUR = 3_600_000;
const PLAN = { short_id: 'pl-60', title: 'The plan', done: 1, total: 4, size: 4 };
const BIG = { short_id: 'pl-9', title: 'The program', done: 61, total: 149, size: 149 };
const step = (key: string, title: string, over: Record<string, unknown> = {}) => ({ key, title, tier: 'critical' as const, tier_set_by: 'pass' as const, refs: [], done: false, ...over });
const session = (id: string, state: string, over: Record<string, unknown> = {}) => ({ short_id: id, conversation_id: `conv-${id}`, title: `Session ${id}`, state, mine: true, workflow: false, why: ['mapped' as const], last_active_at: NOW - HOUR, ...over });
const link = (key: string, sessions: unknown[] = [], over: Record<string, unknown> = {}) => ({ key, sessions, sessions_more: 0, plan: null, part_of: [], looks_done: false, correction_pending: false, ...over });
const row = (over: Record<string, unknown> = {}) => ({
  _id: 'p7', short_id: 'pri-7', title: 'Priorities for Union', summary: '', status: 'active', rank: 2, person_pos: 2, ai_rank: 2, rank_source: 'person', serves: null,
  steps: [
    step('s1', 'Live behind a flag', { done: true, done_at: NOW - HOUR }),
    step('s2', 'Calibrate goal finding'),
    step('s3', 'Session mapping reaches 0.75'),
    step('s4', 'Priorities page redesign'),
    step('p1', 'Pill hover card', { tier: 'polish' }),
    step('p2', 'Notes are tidy', { tier: 'polish', done: true }),
  ],
  counts: { critical_done: 1, critical_total: 4 },
  workspace: 'team:t1', user_id: 'me', owner: 'Jason', mine: true, first_seen_at: NOW - 30 * HOUR, last_active_at: NOW, done_at: null,
  session_count: 3, session_count_more: false, sessions: [], correction_pending: false, plan: null,
  links: [
    link('s1'),
    link('s2', [session('a', 'needs_you'), session('w', 'working', { last_active_at: NOW })]),
    link('s3', [session('b', 'dormant')]),
    link('s4'),
    link('p1'),
    link('p2'),
  ],
  ...over,
}) as any;
/** `asking`: the conversations the sidebar files under Needs You (the inbox's live verdict); the rest keep the server's state. */
const model = (r: any, asking: string[] = []) => buildModels([r], undefined, (id) => (asking.includes(id) ? { mark: 'needs_you', asks: true, target: id } : undefined), lastDays(10, NOW))[0];
const ms = (r: any, key: string, asking: string[] = []) => model(r, asking).milestones.find((x) => x.key === key)!;

/** Every write a press makes, by name and arguments. */
function recorder() {
  const calls: Array<[string, ...unknown[]]> = [];
  const writes = new Proxy({}, { get: (_t, name: string) => (...args: unknown[]) => { calls.push([name, ...args]); } }) as PriorityWrites;
  return { calls, writes };
}
const noUi = { open: () => {}, rename: () => {}, moveTo: () => {}, snooze: () => {}, mergeInto: () => {}, hide: () => {}, brainstorm: () => {}, copyLink: () => {} };

describe("a milestone's mark", () => {
  it('needs you wins over working, and is the session to answer', () => {
    const mark = milestoneMark(ms(row(), 's2', ['conv-a']));
    expect(mark).toMatchObject({ kind: 'needs_you', session: { short_id: 'a' }, label: 'Needs you: Session a' });
  });

  it("an ask the sidebar does not file under Needs You is not one: the line shows what else is on it", () => {
    expect(milestoneMark(ms(row(), 's2'))).toEqual({ kind: 'quiet', status: 'working', label: 'Working' });
  });

  it('a sleeping session is a quiet moon; done is a check', () => {
    expect(milestoneMark(ms(row(), 's3'))).toEqual({ kind: 'quiet', status: 'dormant', label: 'Sleeping' });
    expect(milestoneMark(ms(row(), 's1'))).toEqual({ kind: 'quiet', status: 'done', label: 'Done' });
  });

  it('an open milestone nobody is on is New session, on a teammate\'s active priority as on the owner\'s', () => {
    expect(milestoneMark(ms(row(), 's4')).kind).toBe('start');
    expect(milestoneMark(ms(row({ mine: false, rank: 1 }), 's4')).kind).toBe('start');
  });

  it("someone else's ask reads Needs you, as the viewer's own would", () => {
    const theirs = row({ links: [link('s1'), link('s2', [session('a', 'needs_you', { mine: false })]), link('s3'), link('s4'), link('p1'), link('p2')] });
    expect(milestoneMark(ms(theirs, 's2')).kind).toBe('needs_you');
  });
});

describe("a list row's milestones (web lib/priorityNav listedMilestones, the Filter sheet's Show rows)", () => {
  const keys = (m: ReturnType<typeof model>, show = { done: false, polish: false }) => listedMilestones(m, show).map((x) => x.key);

  it('Show off: the open critical ones alone; done and polish are not drawn', () => {
    expect(keys(model(row()))).toEqual(['s2', 's3', 's4']);
  });

  it('Show on: polish (open, then done) after the open ones, then the done critical ones', () => {
    expect(keys(model(row()), { done: false, polish: true })).toEqual(['s2', 's3', 's4', 'p1', 'p2']);
    expect(keys(model(row()), { done: true, polish: false })).toEqual(['s2', 's3', 's4', 's1']);
    expect(keys(model(row()), { done: true, polish: true })).toEqual(['s2', 's3', 's4', 'p1', 'p2', 's1']);
  });

  it('needs you outranks done and polish: one that asks is drawn with the open ones whatever Show says', () => {
    const asking = row({ links: [link('s1', [session('q', 'working')]), link('s2'), link('s3'), link('s4'), link('p1', [session('pq', 'working')]), link('p2')] });
    expect(keys(model(asking, ['conv-q', 'conv-pq']))).toEqual(['s1', 's2', 's3', 's4', 'p1']);
    expect(keys(model(asking))).toEqual(['s2', 's3', 's4']);
  });

  it("each Show row's count is what turning it on alone would add across the listed priorities", () => {
    expect(showCounts([model(row())])).toEqual({ done: 1, polish: 2 });
    expect(showCounts([model(row()), model(row({ _id: 'p8', short_id: 'pri-8', steps: [step('s9', 'Done too', { done: true })], links: [link('s9')] }))])).toEqual({ done: 2, polish: 2 });
    // One that asks is listed already, so turning Show on adds nothing for it.
    const asking = row({ links: [link('s1', [session('q', 'working')]), link('s2'), link('s3'), link('s4'), link('p1'), link('p2')] });
    expect(showCounts([model(asking, ['conv-q'])])).toEqual({ done: 0, polish: 2 });
    expect(showCounts([])).toEqual({ done: 0, polish: 0 });
  });
});

describe('an open milestone', () => {
  it('sorts sessions the way the sidebar files them and folds the closed ones', () => {
    const r = row({ links: [link('s1'), link('s2', [
      session('i', 'idle', { last_active_at: NOW }),
      session('k', 'killed'),
      session('w', 'working', { last_active_at: NOW - 3 * HOUR }),
      session('a', 'needs_you', { last_active_at: NOW - 5 * HOUR }),
      session('d', 'dormant'),
      session('f', 'done'),
    ], { sessions_more: 2 }), link('s3'), link('s4'), link('p1'), link('p2')] });
    const c = connectedOf(ms(r, 's2', ['conv-a']));
    expect(c.live.map((s) => s.short_id)).toEqual(['a', 'w', 'd', 'i']);
    expect(c.closed.map((s) => s.short_id).sort()).toEqual(['f', 'k']);
    expect(c.more).toBe(2);
  });

  it('closed sessions put the shipped first, each keeping the sidebar order; a shipped one draws done, its live state wins when it is live', () => {
    const r = row({ links: [link('s1'), link('s2', [
      session('k', 'killed', { last_active_at: NOW }),
      session('x', 'killed', { last_active_at: NOW - 2 * HOUR }),
      session('f', 'done', { last_active_at: NOW - 3 * HOUR }),
      session('w', 'working'),
    ]), link('s3'), link('s4'), link('p1'), link('p2')], shipped_sessions: ['conv-x', 'conv-w'] });
    const c = connectedOf(ms(r, 's2'));
    expect(c.closed.map((s) => s.short_id)).toEqual(['x', 'f', 'k']);
    expect(c.closed.map((s) => sessionRowStatus(s))).toEqual([{ mark: 'done', shipped: true }, { mark: 'done', shipped: false }, { mark: 'killed', shipped: false }]);
    expect(sessionRowStatus(c.live[0])).toEqual({ mark: 'working', shipped: false });
  });

  it("the priority's screen orders every milestone by state, critical before polish within one, done last", () => {
    const m = model(row(), ['conv-a']);
    expect(milestonesByState(m.milestones).map((x) => `${x.key}:${x.state.kind}`)).toEqual(['s2:needs_you', 's3:dormant', 's4:start', 'p1:start', 's1:done', 'p2:done']);
  });

  it("a session's row draws the mark its inbox draws (Done's check, the stash tray, an error), and the milestone its best in the rail's order", () => {
    const r = row({ links: [link('s1'), link('s2', [session('f', 'idle'), session('t', 'idle'), session('e', 'idle')]), link('s3'), link('s4'), link('p1'), link('p2')] });
    const drawn: Record<string, any> = { 'conv-f': 'done', 'conv-t': 'stashed', 'conv-e': 'error' };
    const m = buildModels([r], undefined, (id) => (drawn[id] ? { mark: drawn[id], asks: false, target: id } : undefined), lastDays(10, NOW))[0].milestones.find((x) => x.key === 's2')!;
    expect(milestoneMark(m)).toEqual({ kind: 'quiet', status: 'error', label: 'Error' });
    // Its change on its way out: the rocket, as the inbox draws it.
    const ship = buildModels([r], undefined, (id) => (id === 'conv-f' ? { mark: 'shipping' as const, asks: false, target: id } : undefined), lastDays(10, NOW))[0].milestones.find((x) => x.key === 's2')!;
    expect(milestoneMark(ship)).toEqual({ kind: 'quiet', status: 'shipping', label: 'Shipping' });
    const rows = Object.fromEntries(connectedOf(m).live.map((x) => [x.short_id, [x.state, sessionRowMark(x)]]));
    expect(rows).toEqual({ f: ['idle', 'done'], t: ['idle', 'stashed'], e: ['idle', 'error'] });
    // Not drawn: the row draws its own state.
    expect(sessionRowMark(ms(row(), 's3').sessions[0])).toBe('dormant');
  });

  it("an error the phone files under Needs You still needs you on the milestone, its row drawing the error", () => {
    const r = row({ links: [link('s1'), link('s2', [session('e', 'idle')]), link('s3'), link('s4'), link('p1'), link('p2')] });
    const m = buildModels([r], undefined, (id) => (id === 'conv-e' ? { mark: 'error' as const, asks: true, target: id } : undefined), lastDays(10, NOW))[0].milestones.find((x) => x.key === 's2')!;
    expect(milestoneMark(m)).toMatchObject({ kind: 'needs_you', session: { short_id: 'e' } });
    expect(sessionRowMark(m.sessions[0])).toBe('error');
  });

  it("a session riding its role's lead opens the lead: the Needs you mark and its row both carry the lead as their target", () => {
    const r = row({ links: [link('s1'), link('s2', [session('r', 'working')]), link('s3'), link('s4'), link('p1'), link('p2')] });
    const m = buildModels([r], undefined, (id) => (id === 'conv-r' ? { mark: 'needs_you' as const, asks: true, target: 'conv-lead' } : undefined), lastDays(10, NOW))[0].milestones.find((x) => x.key === 's2')!;
    const mark = milestoneMark(m);
    expect(mark).toMatchObject({ kind: 'needs_you', session: { short_id: 'r', target: 'conv-lead' } });
    expect(m.sessions[0].target).toBe('conv-lead');
    // Not drawn: its own conversation.
    expect(ms(row(), 's3').sessions[0].target).toBe('conv-b');
  });

  it("a session the phone does not draw whose own state asks reads idle, never sleeping", () => {
    const m = ms(row(), 's2');
    expect(m.sessions.find((x) => x.short_id === 'a')!.state).toBe('idle');
    expect(milestoneMark(m).kind).not.toBe('dormant');
  });

  it("names only its own plan and the big plans it is part of, never the priority's, on the list as on the screen (web parity)", () => {
    const r = row({ plan: PLAN, links: [link('s1'), link('s2', [], { part_of: [BIG] }), link('s3', [], { plan: { ...PLAN, short_id: 'pl-61' } }), link('s4'), link('p1'), link('p2')] });
    const m = model(r);
    const s2 = m.milestones.find((x) => x.key === 's2')!;
    expect(connectedOf(s2).plans).toEqual([{ plan: BIG, partOf: true }]);
    expect(connectedOf(m.milestones.find((x) => x.key === 's3')!).plans.map((p) => p.plan.short_id)).toEqual(['pl-61']);
    expect(connectedOf(m.milestones.find((x) => x.key === 's4')!).plans).toEqual([]);
  });

  it('carries its tasks and pull requests; an "Eval request:" task is an ordinary task', () => {
    const r = row({ steps: [step('s2', 'Work the open eval requests', { refs: [{ kind: 'task', id: 'ct-1' }, { kind: 'pr', id: 'acme/app#12' }] })], links: [link('s2')] });
    const c = connectedOf(model(r).milestones[0]);
    expect(c.tasks).toEqual(['ct-1']);
    expect(c.prs).toEqual(['acme/app#12']);
    expect(Object.keys(c).sort()).toEqual(['closed', 'live', 'more', 'plans', 'prs', 'tasks']);
  });

  it("a workflow step's session reads as what it works on, never its id", () => {
    expect(sessionLabel({ title: 'Review · ct-98544 tidy the list' }, (id) => (id === 'ct-98544' ? 'Tidy the priorities list' : undefined))).toBe('Review: Tidy the priorities list');
    expect(sessionLabel({ title: 'Review · ct-98544 tidy the list' })).toBe('Review: tidy the list');
    expect(sessionLabel({ title: 'Eval case scoping' })).toBe('Eval case scoping');
    expect(sessionLabel({ title: '' })).toBe('Untitled session');
  });

  it("names the task or plan a workflow step's session works on, and nothing for another title", () => {
    expect(workflowRef('Review · ct-98544 tidy the list')).toBe('ct-98544');
    expect(workflowRef('Ship · pl-12')).toBe('pl-12');
    expect(workflowRef('Eval case scoping')).toBeNull();
  });

  it('says how long ago', () => {
    expect(age(NOW - 6 * 60_000, NOW)).toBe('6m ago');
    expect(age(NOW, NOW)).toBe('just now');
  });
});

describe('ten days', () => {
  it('an empty day is a thin line; a busier one is taller and darker, capped at the shared peak', () => {
    expect(dayBar(0, 10, 20)).toEqual({ height: 2, opacity: 1 });
    const some = dayBar(2, 10, 20);
    const peak = dayBar(10, 10, 20);
    expect(some.height).toBeLessThan(peak.height);
    expect(some.opacity).toBeLessThan(peak.opacity);
    expect(peak).toEqual({ height: 20, opacity: 1 });
    expect(dayBar(40, 10, 20)).toEqual(peak);
  });

  it('labels a day by its date, today as Today', () => {
    expect(dayLabel('2026-11-07', false)).toBe('7');
    expect(dayLabel('2026-11-26', true)).toBe('Today');
  });
});

describe('the menus press web\'s writes', () => {
  const own = [row({ short_id: 'pri-1', rank: 1 }), row(), row({ short_id: 'pri-9', rank: 3 })];

  const labels = (r: any) => priorityMenu(r, own, recorder().writes, noUi, NOW).items.map((i) => i.label);
  const DAY = 24 * HOUR;

  it("an open priority's ⋯: the moves (the phone has no drag), then web's verbs in web's order, each pressing the same write", () => {
    const { calls, writes } = recorder();
    let snoozed = false;
    let brainstormed = false;
    let movedTo = false;
    const { title, items } = priorityMenu(row(), own, writes, { ...noUi, moveTo: () => { movedTo = true; }, snooze: () => { snoozed = true; }, brainstorm: () => { brainstormed = true; } }, NOW);
    expect(title).toBe('#2 · you placed it');
    expect(items.map((i) => i.label)).toEqual(['Open', 'Rename', 'Move up', 'Move down', 'Move to #…', 'Snooze…', 'Defer', 'Stash', 'Mark done', 'Close', 'Merge into…', 'Brainstorm', 'Copy link']);
    for (const label of ['Move up', 'Move down', 'Move to #…', 'Snooze…', 'Defer', 'Stash', 'Mark done', 'Close', 'Brainstorm']) items.find((i) => i.label === label)!.onPress();
    expect(snoozed && brainstormed && movedTo).toBe(true);
    expect(calls).toEqual([['move', 'pri-7', 'up'], ['move', 'pri-7', 'down'], ['defer', 'pri-7'], ['setAside', 'pri-7'], ['markDone', 'pri-7'], ['close', 'pri-7']]);
    // The first has no Move up, the last no Move down; Move to #… lists every open place, its own marked.
    expect(labels(own[0])).not.toContain('Move up');
    expect(labels(own[2])).not.toContain('Move down');
    const places = moveToItems(row(), own, writes, NOW);
    expect(places.map((p) => [p.label, !!p.selected])).toEqual([['#1', false], ['#2', true], ['#3', false]]);
    places[0].onPress();
    expect(calls.at(-1)).toEqual(['move', 'pri-7', 1]);
  });

  it('only an open priority moves; no menu offers Set aside or Correct…', () => {
    const states = [row({ snoozed_until: NOW + DAY }), row({ status: 'set_aside', rank: null }), row({ status: 'quiet', rank: null }), row({ status: 'done', rank: null })];
    for (const r of states) {
      for (const l of labels(r)) expect(['Move up', 'Move down', 'Move to #…', 'Set aside', 'Correct…']).not.toContain(l);
    }
    for (const l of labels(row())) expect(['Set aside', 'Correct…']).not.toContain(l);
    const s = row().steps[1];
    expect(milestoneMenu(row(), s, recorder().writes, { rename: () => {}, drop: () => {}, brainstorm: () => {} }).map((i) => i.label)).not.toContain('Correct…');
  });

  it('a sleeping priority wakes now or closes; a stashed or quiet one restores or closes', () => {
    const { calls, writes } = recorder();
    const sleeping = row({ snoozed_until: NOW + DAY });
    expect(standingOf(sleeping, NOW)).toBe('sleeping');
    const items = priorityMenu(sleeping, own, writes, noUi, NOW).items;
    expect(items.map((i) => i.label)).toEqual(['Open', 'Rename', 'Wake now', 'Close', 'Brainstorm', 'Copy link']);
    items.find((i) => i.label === 'Wake now')!.onPress();
    expect(calls).toEqual([['restore', 'pri-7']]);
    // A snooze that has passed is open again.
    expect(standingOf(row({ snoozed_until: NOW - 1 }), NOW)).toBe('open');
    for (const status of ['set_aside', 'quiet']) {
      expect(labels(row({ status, rank: null }))).toEqual(['Open', 'Rename', 'Restore', 'Close', 'Brainstorm', 'Copy link']);
    }
  });

  it('a done or closed priority restores or hides from the timeline; a hidden one shows again', () => {
    const { calls, writes } = recorder();
    let hidden = false;
    const done = row({ status: 'done', rank: null, done_at: NOW });
    const items = priorityMenu(done, own, writes, { ...noUi, hide: () => { hidden = true; } }, NOW).items;
    expect(items.map((i) => i.label)).toEqual(['Open', 'Rename', 'Restore', 'Hide from timeline', 'Brainstorm', 'Copy link']);
    items.find((i) => i.label === 'Hide from timeline')!.onPress();
    items.find((i) => i.label === 'Restore')!.onPress();
    expect(hidden).toBe(true);
    expect(labels(row({ status: 'done', abandoned: true, rank: null }))).toContain('Hide from timeline');
    const shown = priorityMenu(row({ status: 'done', archived: true, rank: null }), own, writes, noUi, NOW).items.find((i) => i.label === 'Show in timeline')!;
    shown.onPress();
    expect(calls).toEqual([['restore', 'pri-7'], ['archive', 'pri-7', false]]);
  });

  it("on the priority's own screen there is no Open", () => {
    const { writes } = recorder();
    const { open: _open, ...screenUi } = noUi;
    expect(priorityMenu(row(), own, writes, screenUi).items.map((i) => i.label)).not.toContain('Open');
  });

  it("a teammate's priority ⋯ holds Open and Copy link alone, in every state", () => {
    const { writes } = recorder();
    for (const over of [{}, { snoozed_until: NOW + DAY }, { status: 'set_aside' }, { status: 'done' }]) {
      expect(priorityMenu(row({ mine: false, rank: null, ...over }), [], writes, noUi, NOW).items.map((i) => i.label)).toEqual(['Open', 'Copy link']);
    }
  });

  it("Merge into… only while the owner has another active priority", () => {
    expect(priorityMenu(row(), [row()], recorder().writes, noUi, NOW).items.map((i) => i.label)).not.toContain('Merge into…');
  });

  it("Snooze… offers web's presets, each snoozing until its time", () => {
    const { calls, writes } = recorder();
    const at = new Date(2026, 11, 12, 15, 0).getTime(); // a Saturday afternoon
    const items = snoozeItems(row(), writes, at);
    expect(items.map((i) => i.label)).toEqual(['Tomorrow', 'Next Monday', 'In 2 weeks', 'Next month']);
    items[0].onPress();
    expect(calls).toEqual([['snooze', 'pri-7', new Date(2026, 11, 13, 9, 0).getTime()]]);
  });

  it('a row says when a sleeping one wakes, and where a past one stands; an open one says nothing', () => {
    const at = new Date(2026, 11, 12, 15, 0).getTime();
    expect(rowBadge(row(), at)).toBeNull();
    expect(rowBadge(row({ snoozed_until: new Date(2026, 11, 15, 9, 0).getTime() }), at)).toBe('Wakes Tue Dec 15');
    expect(rowBadge(row({ snoozed_until: new Date(2026, 11, 13, 9, 0).getTime() }), at)).toBe('Wakes tomorrow 9 AM');
    expect(rowBadge(row({ snoozed_until: at - 1 }), at)).toBeNull();
    expect(rowBadge(row({ status: 'set_aside' }), at)).toBe('Stashed');
    expect(rowBadge(row({ status: 'quiet', last_active_at: new Date(2026, 10, 30).getTime() }), at)).toBe('Idle since Nov 30');
    expect(rowBadge(row({ status: 'done', abandoned: true, done_at: at }), at)).toBe('✕ Closed Dec 12');
    expect(rowBadge(row({ status: 'done', done_at: at }), at)).toBe('✓ Done Dec 12');
  });

  it("a milestone's ⋯: Done or Undone, Rename, tier, Drop, Brainstorm", () => {
    const { calls, writes } = recorder();
    const s = row().steps[1];
    let brainstormed = false;
    const items = milestoneMenu(row(), s, writes, { rename: () => {}, drop: () => {}, brainstorm: () => { brainstormed = true; } });
    expect(items.map((i) => i.label)).toEqual(['Done', 'Rename', 'Move to polish', 'Drop…', 'Brainstorm']);
    items[0].onPress();
    items[2].onPress();
    items[4].onPress();
    expect(brainstormed).toBe(true);
    expect(calls).toEqual([['setStepDone', 'pri-7', 's2', true], ['setStepTier', 'pri-7', 's2', 'polish']]);
    expect(milestoneMenu(row(), row().steps[0], writes, { rename: () => {}, drop: () => {}, brainstorm: () => {} })[0].label).toBe('Undone');
  });

  it("a session's ⋯ takes it off the milestone or the priority, or moves it", () => {
    const { calls, writes } = recorder();
    const items = sessionMenu(row(), { short_id: 'b', mine: true }, 's3', writes, { moveTo: () => {} })!;
    expect(items.map((i) => i.label)).toEqual(['Not this milestone', 'Not this priority', 'Move to…']);
    items[0].onPress();
    items[1].onPress();
    expect(calls).toEqual([['moveSession', 'b', 'pri-7', 'pri-7', null], ['sessionNotThis', 'b', 'pri-7']]);
  });

  it("either owner may unlink a session from a priority; only the owner of both moves it; nobody else gets a menu", () => {
    const { writes } = recorder();
    const noMove = { moveTo: () => {} };
    expect(sessionMenu(row({ mine: false }), { short_id: 'b', mine: true }, 's3', writes, noMove)!.map((i) => i.label)).toEqual(['Not this priority']);
    expect(sessionMenu(row(), { short_id: 'b', mine: false }, 's3', writes, noMove)!.map((i) => i.label)).toEqual(['Not this priority']);
    expect(sessionMenu(row({ mine: false }), { short_id: 'b', mine: false }, 's3', writes, noMove)).toBeNull();
    // A co-owned session (mine, started by someone else): the server refuses its unlink on a teammate's priority, so no menu.
    expect(sessionMenu(row({ mine: false }), { short_id: 'b', mine: true, started_by_viewer: false }, 's3', writes, noMove)).toBeNull();
    expect(sessionMenu(row(), { short_id: 'b', mine: true, started_by_viewer: false }, 's3', writes, noMove)!.map((i) => i.label)).toEqual(['Not this priority']);
  });

  it("a session moves to this priority's other open milestones (critical first), then the owner's others", () => {
    const targets = sessionTargets(row(), own, 's3').map((t) => `${t.priority.short_id}/${t.step.key}`);
    expect(targets.slice(0, 3)).toEqual(['pri-7/s2', 'pri-7/s4', 'pri-7/p1']);
    expect(targets).not.toContain('pri-7/s1');
    expect(targets).toContain('pri-1/s2');
    expect(targets).toContain('pri-9/s3');
  });
});

describe('New session', () => {
  it("seeds web's brief and links the session to the priority, milestone and plan at creation", () => {
    const r = row({
      steps: [step('s1', 'Priorities live behind a flag', { done: true }), step('s2', 'Calibrate goal finding', { refs: [{ kind: 'task', id: 'ct-9001' }, { kind: 'task', id: 'ct-9002' }] })],
      links: [link('s1'), link('s2', [], { plan: PLAN })],
    });
    const m = model(r).milestones[1];
    expect(milestoneMark(m).kind).toBe('start');
    const tasks: Record<string, { _id: string; title: string; status: string }> = { 'ct-9001': { _id: 'task-old', title: 'Old scorer', status: 'done' }, 'ct-9002': { _id: 'task-new', title: 'Write the scorer', status: 'open' } };
    const { seed, start, task } = startCompose(r, m, (id) => tasks[id]);
    expect(start).toEqual({ priority: 'pri-7', priority_step: 's2', plan: 'pl-60' });
    // The milestone's first open task is bound too, as web's binds it; never a finished one.
    expect(task).toEqual({ _id: 'task-new', short_id: 'ct-9002', title: 'Write the scorer', status: 'open' });
    // The sheet's create carries all of it: createSession's priority, priority_step, plan and the task as its linked object.
    expect(linkedCreateArgs(start, task)).toEqual({ priority: 'pri-7', priority_step: 's2', plan: 'pl-60', linked_object: { type: 'task', id: 'task-new' } });
    expect(linkedCreateArgs(null, null)).toEqual({});
    expect(seed).toBe('pri-7, milestone: Calibrate goal finding\nOpen tasks:\n- ct-9002 Write the scorer\nPlan: pl-60\nRun `cast priorities show pri-7` for current detail.');
    // Exactly what web's New session link carries.
    const web = parseComposeLink(new URL(milestoneStartHref(r, m, (id) => tasks[id]), 'https://app.test').searchParams)!;
    expect(web.draft).toBe(seed);
    expect([web.priority, web.step, web.plan]).toEqual([start.priority, start.priority_step, start.plan]);
    // The sheet opens with the brief and holds the link for its create.
    openCompose(seed, [], start, task);
    expect(useCompose.getState()).toMatchObject({ open: true, seed, start, task });
    openCompose('plain');
    expect(useCompose.getState().start).toBeNull();
    expect(useCompose.getState().task).toBeNull();
  });
});

describe('the list across workspaces', () => {
  // The viewer in Codecast (active) and Union, a teammate in both; one done priority of the viewer's in Codecast, which is the
  // Completed timeline's (lib/priorityTimeline), never a section's.
  const p = (short_id: string, workspace: string, user: 'me' | 'ashot', rank: number | null, over: Record<string, unknown> = {}) =>
    row({ _id: short_id, short_id, title: short_id, workspace, user_id: user, owner: user === 'me' ? 'Jason' : 'Ashot', mine: user === 'me', rank, person_pos: user === 'me' ? rank : null, ai_rank: rank, owner_image: user === 'ashot' ? 'https://x/ashot.png' : null, ...over });
  const rows = [
    p('u-me-1', 'team:union', 'me', 1),
    p('c-me-1', 'team:codecast', 'me', 1),
    p('c-me-2', 'team:codecast', 'me', 2),
    p('c-me-done', 'team:codecast', 'me', null, { status: 'done', done_at: NOW }),
    p('c-ash-1', 'team:codecast', 'ashot', 1),
    p('c-ash-2', 'team:codecast', 'ashot', 2),
    p('u-ash-1', 'team:union', 'ashot', 1),
  ];
  const workspaceNames = { 'team:codecast': 'Codecast', 'team:union': 'Union' };
  const opts = { activeWorkspace: 'team:union', hidden: [] as string[], workspaceNames };
  const layout = (groupBy: string, over: Partial<typeof opts> = {}, list = rows) => {
    const o = { ...opts, ...over };
    const controls = pageControls(list, o);
    return sectionItems(buildSections(list, { ...o, groupBy }), { headings: controls.showSectionHeadings, people: controls.showGroupBy });
  };
  const said = (items: ReturnType<typeof sectionItems>) => items.map((i) =>
    i.kind === 'heading' ? `${i.level === 'section' ? '#' : '-'} ${i.name}${i.count != null ? ` ${i.count}` : ''}` : i.kind === 'past' ? `fold ${i.rows.length}` : `${i.row.short_id}${i.face ? ' @' : ''}`);

  it('by default: the active workspace first, each person labelled inside it, the fold last in its group', () => {
    expect(said(layout('workspace_person'))).toEqual([
      '# Union 2', '- You', 'u-me-1', '- Ashot', 'u-ash-1',
      '# Codecast 4', '- You', 'c-me-1', 'c-me-2', '- Ashot', 'c-ash-1', 'c-ash-2',
    ]);
  });

  it("Workspace grouping interleaves by rank, the viewer first within one, each with its owner's face", () => {
    expect(said(layout('workspace'))).toEqual([
      '# Union 2', 'u-me-1 @', 'u-ash-1 @',
      '# Codecast 4', 'c-me-1 @', 'c-ash-1 @', 'c-me-2 @', 'c-ash-2 @',
    ]);
  });

  it('Person then workspace: a heading per person with their face, a label per workspace', () => {
    const items = layout('person_workspace');
    expect(said(items)).toEqual([
      '# You 3', '- Union', 'u-me-1', '- Codecast', 'c-me-1', 'c-me-2',
      '# Ashot 3', '- Union', 'u-ash-1', '- Codecast', 'c-ash-1', 'c-ash-2',
    ]);
    const ashot = items.find((i) => i.kind === 'heading' && i.name === 'Ashot');
    expect(ashot).toMatchObject({ mark: { face: { owner_image: 'https://x/ashot.png' } } });
  });

  it('a hidden workspace leaves its section out; one workspace left draws no heading', () => {
    expect(said(layout('workspace_person', { hidden: ['team:union'] }))).toEqual(['- You', 'c-me-1', 'c-me-2', '- Ashot', 'c-ash-1', 'c-ash-2']);
  });

  it('the viewer alone in one workspace: no heading, no person label', () => {
    expect(said(layout('workspace_person', {}, rows.filter((r) => r.mine && r.workspace === 'team:codecast')))).toEqual(['c-me-1', 'c-me-2']);
  });

  it("a teammate's ranks read 1..n as the server numbered them", () => {
    const items = layout('workspace_person', { hidden: ['team:union'] }).filter((i) => i.kind === 'row' && !i.row.mine);
    expect(items.map((i) => (i.kind === 'row' ? i.row.rank : null))).toEqual([1, 2]);
  });

  it('every row the list draws, folded ones included, gets a model', () => {
    expect(itemRows(layout('workspace')).map((r) => r.short_id).sort()).toEqual(rows.filter((r) => r.status !== 'done').map((r) => r.short_id).sort());
  });

  it("a Workspace row's press hides its workspace, and shows it again", () => {
    expect(toggleHidden([], 'team:union')).toEqual(['team:union']);
    expect(toggleHidden(['team:union', 'user:me'], 'team:union')).toEqual(['user:me']);
  });

  it('Group by offers what the page allows, the current one checked, and a press on it changes nothing', () => {
    const chosen: string[] = [];
    const items = groupBySheet(pageControls(rows, opts).groupByOptions, 'workspace', (g) => chosen.push(g));
    expect(items.map((i) => `${i.label}${i.selected ? ' ✓' : ''}`)).toEqual(['Workspace, then person', 'Person, then workspace', 'Workspace ✓', 'None']);
    items[2].onPress();
    items[1].onPress();
    expect(chosen).toEqual(['person_workspace']);
  });

  it("a teammate's milestone reads from mapped_links: its real state, and Start on an open one", () => {
    const theirs = p('c-ash-9', 'team:codecast', 'ashot', 1, {
      links: undefined,
      mapped_links: [link('s1'), link('s2', [session('z', 'dormant', { mine: false })]), link('s3'), link('s4'), link('p1'), link('p2')],
    });
    expect(milestoneMark(ms(theirs, 's2'))).toEqual({ kind: 'quiet', status: 'dormant', label: 'Sleeping' });
    expect(milestoneMark(ms(theirs, 's4')).kind).toBe('start');
  });
});

describe('filters and sort (the pref is the truth on the phone)', () => {
  const p = (short_id: string, workspace: string, user: 'me' | 'ashot', over: Record<string, unknown> = {}) =>
    row({ _id: short_id, short_id, title: short_id, workspace, user_id: user, owner: user === 'me' ? 'Jason' : 'Ashot', mine: user === 'me', ...over });
  const rows = [
    p('c-me-1', 'team:codecast', 'me', { plan: PLAN }),
    p('c-me-2', 'team:codecast', 'me', { steps: [step('s1', 'All done', { done: true })], links: [link('s1')] }),
    p('c-me-done', 'team:codecast', 'me', { status: 'done', done_at: NOW }),
    p('c-ash-1', 'team:codecast', 'ashot'),
    p('u-ash-1', 'team:union', 'ashot', { steps: [step('s1', 'Quiet one')], links: [link('s1')] }),
  ];
  const workspaces = [{ key: 'team:codecast', name: 'Codecast', count: 3 }, { key: 'team:union', name: 'Union', count: 1 }];
  const kindsOf = kindsOfModels(buildModels(rows, undefined, () => undefined, lastDays(10, NOW)));
  const sheet = (filters = DEFAULT_FILTERS, hidden: string[] = [], show = { done: false, polish: false }) =>
    filterSheetSections({ show, showCounts: { done: 4, polish: 1 }, counts: facetCounts(rows, filters, hidden, kindsOf), filters, hidden, people: peopleOf(rows), workspaces, showWorkspaces: true });
  const said = (sections: ReturnType<typeof sheet>) => Object.fromEntries(sections.map((s) => [s.title, s.rows.map((r) => `${r.label}${r.checked ? ' ✓' : ''} ${r.count}`)]));

  it('reads the pref with defaults: unknown values dropped, never a search text', () => {
    expect(viewOfPref(undefined)).toEqual({ filters: DEFAULT_FILTERS, sort: 'rank', hidden: [] });
    // A pref from before Completed names `done`: it reads as Completed.
    expect(viewOfPref({ filters: { people: ['me', 3], statuses: ['done', 'bogus'], critical: true, q: 'stale' }, sort: 'recent', hidden: ['team:union'], compact: true }))
      .toEqual({ filters: { ...DEFAULT_FILTERS, people: ['me'], statuses: ['completed'], critical: true }, sort: 'recent', hidden: ['team:union'] });
    expect(viewOfPref({ sort: 'sideways' }).sort).toBe('rank');
  });

  it('a change replaces only the facets it names and keeps the rest of the bag; the search text is never written', () => {
    const current = { group_by: 'workspace', compact: true, collapsed: ['ws:team:x'], filters: { people: ['me'], statuses: [], milestones: [], critical: false, plan: false }, sort: 'newest', hidden: ['team:union'] };
    const opened = viewOfPref(current);
    expect(prefAfter(current, opened, { milestones: ['needs_you'] })).toEqual({
      ...current,
      filters: { people: ['me'], statuses: [], milestones: ['needs_you'], critical: false, plan: false },
    });
    expect(prefAfter(current, opened, { q: 'flag' })).toBeNull();
    const written = prefAfter(current, opened, { q: 'flag', sort: 'rank' })!;
    expect(written.sort).toBe('rank');
    expect(written.filters).not.toHaveProperty('q');
    expect(prefAfter(current, opened, CLEAR_ALL_FILTERS)).toEqual({ ...current, filters: { people: [], statuses: [], milestones: [], critical: false, plan: false }, hidden: [] });
  });

  it('the sheet lists Show first, then every facet with faceted counts', () => {
    expect(Object.keys(said(sheet()))[0]).toBe('Show');
    expect(said(sheet())).toEqual({
      Show: ['Done milestones 4', 'Polish milestones 1'],
      // c-me-2 (its one critical milestone done) and c-me-done are Completed, never Active.
      Person: ['You 1', 'Ashot 2'],
      Workspace: ['Codecast ✓ 2', 'Union ✓ 1'],
      Status: ['Active 3', 'Completed 2', 'Stashed 0', 'Idle 0'],
      Milestones: ['Needs you 0', 'Error 0', 'Working 2', 'Shipping 0', 'Finished 0', 'Sleeping 2', 'Idle 0', 'Nobody on it 3'],
      More: ['Open critical milestones 3', 'Has a plan 1'],
    });
  });

  it("an option's count ignores its own facet, follows the others, and a person with none is left out unless picked", () => {
    const union = sheet({ ...DEFAULT_FILTERS, plan: true }, ['team:union']);
    expect(said(union).Person).toEqual(['You 1']);
    expect(said(union).Workspace).toEqual(['Codecast ✓ 1', 'Union 0']);
    expect(said(sheet({ ...DEFAULT_FILTERS, people: ['ashot'], plan: true })).Person).toEqual(['You 1', 'Ashot ✓ 0']);
  });

  it("a row's press is the change it names", () => {
    const s = sheet({ ...DEFAULT_FILTERS, statuses: ['completed'] }, ['team:union']);
    const press = (title: string, label: string) => s.find((x) => x.title === title)!.rows.find((r) => r.label === label)!.patch;
    expect(press('Status', 'Completed')).toEqual({ statuses: [] });
    expect(press('Status', 'Idle')).toEqual({ statuses: ['completed', 'quiet'] });
    expect(press('Workspace', 'Union')).toEqual({ hidden: [] });
    expect(press('More', 'Has a plan')).toEqual({ plan: true });
  });

  it("a Show row writes the view pref, not the filters: it turns its milestones on, and off again", () => {
    const show = (on: { done: boolean; polish: boolean }, label: string) => sheet(DEFAULT_FILTERS, [], on).find((x) => x.title === 'Show')!.rows.find((r) => r.label === label)!;
    expect(show({ done: false, polish: false }, 'Done milestones')).toMatchObject({ checked: false, show: { show_done: true } });
    expect(show({ done: false, polish: false }, 'Done milestones').patch).toBeUndefined();
    expect(show({ done: false, polish: false }, 'Polish milestones')).toMatchObject({ checked: false, show: { show_polish: true } });
    expect(show({ done: true, polish: true }, 'Done milestones')).toMatchObject({ checked: true, show: { show_done: false } });
    expect(show({ done: true, polish: true }, 'Polish milestones')).toMatchObject({ checked: true, show: { show_polish: false } });
  });

  it("the toolbar's faces lose Group's words first, then Sort's; Filter truncates last", () => {
    const faces = { filter: 100, group: 186, groupBare: 48, sort: 84, sortBare: 48 };
    expect(faceWords({ room: 370, ...faces })).toEqual({ group: true, sort: true });
    expect(faceWords({ room: 369, ...faces })).toEqual({ group: false, sort: true });
    expect(faceWords({ room: 232, ...faces })).toEqual({ group: false, sort: true });
    expect(faceWords({ room: 231, ...faces })).toEqual({ group: false, sort: false });
    // No Group face: Sort keeps its words while it fits beside Filter.
    expect(faceWords({ room: 184, ...faces, group: 0, groupBare: 0 }).sort).toBe(true);
    expect(faceWords({ room: 183, ...faces, group: 0, groupBare: 0 }).sort).toBe(false);
  });

  it('View options holds one line per priority, checked while on, and Collapse all or Expand all only with headings', () => {
    const compact: boolean[] = [];
    let folded = 0;
    const items = viewOptionsSheet(false, (on) => compact.push(on), { allFolded: false, onToggle: () => folded++ });
    expect(items.map((i) => [i.label, !!i.selected, i.icon])).toEqual([['One line per priority', false, 'align-justify'], ['Collapse all', false, 'chevrons-up']]);
    items[0].onPress();
    items[1].onPress();
    expect([compact, folded]).toEqual([[true], 1]);
    expect(viewOptionsSheet(true, () => {}, { allFolded: true, onToggle: () => {} }).map((i) => [i.label, !!i.selected])).toEqual([['One line per priority', true], ['Expand all', false]]);
    expect(viewOptionsSheet(true, () => {}).map((i) => i.label)).toEqual(['One line per priority']);
  });

  it('Sort offers the five sorts, the current one checked, and a press on it changes nothing', () => {
    const chosen: string[] = [];
    const items = sortSheet('recent', (x) => chosen.push(x));
    expect(items.map((i) => `${i.label}${i.selected ? ' ✓' : ''}`)).toEqual(['Rank', 'Recent activity ✓', 'Needs you first', 'Most open critical', 'Newest']);
    items[1].onPress();
    items[4].onPress();
    expect(chosen).toEqual(['newest']);
  });

  it('the foot says what is hidden, and how many of those need you', () => {
    expect(hiddenByFiltersText(12, 0)).toEqual({ hidden: '12 more hidden by filters', needsYou: null });
    expect(hiddenByFiltersText(3, 1, false)).toEqual({ hidden: '3 hidden by filters', needsYou: '1 needs you' });
    expect(hiddenByFiltersText(3, 2).needsYou).toBe('2 need you');
  });
});

describe('the Completed timeline (web lib/priorityTimeline, drawn by components/priorities/CompletedTimeline)', () => {
  const DAY = 24 * HOUR;
  const done = (key: string, at: number, over: Record<string, unknown> = {}) => step(key, key, { done: true, done_at: at, ...over });
  // Two completed (one by its critical path, one marked done), one open, one set aside with its critical path done.
  const rows = [
    row({ _id: 'a', short_id: 'pri-a', title: 'Critical path done', rank: null, first_seen_at: NOW - 3 * DAY, steps: [done('c1', NOW - 2 * DAY), done('c2', NOW - HOUR), step('p1', 'Open polish', { tier: 'polish' }), done('p0', NOW - DAY, { tier: 'polish' })] }),
    row({ _id: 'b', short_id: 'pri-b', title: 'Marked done', status: 'done', rank: null, done_at: NOW - DAY - HOUR, steps: [done('c1', NOW - 5 * DAY)] }),
    row({ _id: 'c', short_id: 'pri-c', title: 'Still open', rank: 1 }),
    row({ _id: 'd', short_id: 'pri-d', title: 'Set aside', status: 'set_aside', rank: null, steps: [done('c1', NOW)] }),
  ];

  it('holds the completed priorities newest first, and every entry has a model the phone draws it from', () => {
    const t = completedTimeline(rows, DEFAULT_FILTERS, [], undefined, NOW);
    const entries = t.days.flatMap((d) => d.entries);
    expect(entries.map((e) => e.row.short_id)).toEqual(['pri-a', 'pri-b']);
    expect(entries[0].critical).toBe(2);
    const models = new Map(buildModels(pageRows(rows), undefined, () => undefined, lastDays(10, NOW)).map((m) => [m.row.short_id, m]));
    expect(entries.every((e) => models.has(e.row.short_id))).toBe(true);
  });

  it('a status filter shows it only with Completed picked', () => {
    expect(completedTimeline(rows, { ...DEFAULT_FILTERS, statuses: ['active'] }, [], undefined, NOW).count).toBe(0);
    expect(completedTimeline(rows, { ...DEFAULT_FILTERS, statuses: ['active', 'completed'] }, [], undefined, NOW).count).toBe(2);
  });

  it("an entry's polish is open ones first, then done, under POLISH x/y; its critical ones fold apart", () => {
    const m = model(rows[0]);
    const { critical, polish, polishCount } = timelineMilestones(m);
    expect(critical.map((x) => x.key)).toEqual(['c1', 'c2']);
    expect(polish.map((x) => x.key)).toEqual(['p1', 'p0']);
    expect(polishCount).toBe('1/2');
    expect(timelineMilestones(model(rows[1])).polish).toEqual([]);
  });

  it("a day's bar: a 2pt line when empty, else height and green by its share of the busiest day", () => {
    expect(completedBar(0, 3)).toEqual({ height: 2, green: null });
    expect(completedBar(3, 3)).toEqual({ height: 18, green: 100 });
    expect(completedBar(1, 4)).toEqual({ height: 5, green: 51 });
  });
});
