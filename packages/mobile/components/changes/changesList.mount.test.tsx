// app/changes and the rows other screens link a change by (docs/architecture/changes.md CH13), over the real store,
// feeders and hooks: records and pull requests as one list in its groups; the filters, on screen, in the address and
// kept; paging back; cold, empty, failed, and filtered to nothing; a server without these functions.
// Run: cd packages/mobile && bun test --isolate components/changes/changesList.mount.test.tsx
import { afterAll, beforeEach, expect, test } from 'bun:test';
import React from 'react';
import { changeAnswer, changeRow } from '../../../web/test-helpers/codeChanges';
import { all, answers, choose, during, has, one, params, popups, press, pushed, reading, reset, set, show, TEAM_ID, useInboxStore, VIEWER_ID, words } from './changeScreens.testkit';

const { default: ChangesScreen } = await import('../../app/changes');
const { LinkedChanges } = await import('./ChangeObjectRow');
const { LooseRuns } = await import('./LooseRuns');
const { resetCodeChangeRechecks } = await import('@codecast/web/hooks/useCodeChanges');

const NOW = Date.now();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const WS = `team:${TEAM_ID}`;
const row = (n: number, over: Parameters<typeof changeRow>[1] = {}) => changeRow(n, { workspace: WS, user_id: VIEWER_ID, started_at: NOW - DAY, created_at: NOW - DAY + n, updated_at: NOW - n * MIN, ...over });
const landed = (n: number, at: number, over = {}) => row(n, { landed_at: at, landed_sha: `${n}`.padStart(8, 'a'), updated_at: at, ...over });
const closed = (n: number, at: number) => row(n, { closed_at: at, updated_at: at });
const run = (n: number, over: Record<string, unknown> = {}) => ({
  _id: `run${n}`.padEnd(32, '0'), workflow_name: 'change', workflow_slug: 'change', status: 'running', user_id: VIEWER_ID, created_at: NOW - 10 * MIN, updated_at: NOW - MIN, project_path: '/src/app',
  current_node_id: 'ci', node_statuses: [{ node_id: 'ci', status: 'running', started_at: NOW - 5 * MIN }], task_id: null, task_short_id: null, task_title: null, pr: null, spawner_conversation_id: null, ...over,
});
const pull = (number: number, over: Record<string, unknown> = {}) => ({ _id: `pr${number}`.padEnd(32, '0'), number, repository: 'acme/app', title: `Pull ${number}`, state: 'open', created_at: NOW - DAY, updated_at: NOW - 5 * MIN, head_ref: `b-${number}`, author_github_username: 'someone', ...over });

const quiet = () => Object.assign(answers, {
  'codeChanges:list': [], 'codeChanges:standing': [], 'codeChanges:finished': { page: [], isDone: true, continueCursor: '' }, 'codeChanges:forTask': [],
  'checkouts:forTeam': [], 'deployTargets:view': { targets: [] }, 'deployReach:get': null, 'workflow_runs:shippingRuns': { runs: [], shippers: [] }, 'pull_requests:getPRsForTimeline': [],
});
beforeEach(async () => { await reset(); resetCodeChangeRechecks(); quiet(); });
afterAll(reset);

const open = (address: Record<string, string> = {}) => { params.value = address; return show(<ChangesScreen />); };
const reopen = async () => { const kept = useInboxStore.getState().clientState; const said = { ...answers }; await reset(); Object.assign(answers, said); set({ clientState: kept }); await open(); };
const rows = () => all(/^change-row-(?!.*-(?:now|age|reading)$)/).map((n) => String(n.props.testID).slice(11));
/** Until `id` is drawn: what says there is nothing waits a moment to be sure (web hooks/useStays). */
const until = async (id: string) => { for (let i = 0; i < 20 && !has(id); i++) await during(() => {}); };
const pick = async (id: string, name: RegExp) => { await press(id); await choose((popups.at(-1) as any).items.find((i: any) => name.test(i.label)).label); };

test('records and pull requests are one list, by who acts next, then shipped, then closed and folded', async () => {
  const moving = row(1, { title: 'Say why a run stopped', branch: 'say-why' });
  answers['codeChanges:list'] = [moving, landed(2, NOW - DAY, { title: 'Shipped one' }), closed(3, NOW - DAY)];
  answers['workflow_runs:shippingRuns'] = { runs: [run(1, { change_id: moving._id, change_short_id: 'chg-1' })], shippers: [] };
  answers['pull_requests:getPRsForTimeline'] = [pull(7, { checks_state: 'failure' })];
  await open();
  expect(all(/^changes-group-/).map((n) => n.props.testID.slice(14))).toEqual(['you', 'check', 'shipped', 'closed']);
  expect(rows()).toHaveLength(3);
  expect(rows().slice(1)).toEqual(['chg-1', 'chg-2']);
  expect(one('changes-group-closed')!.props.accessibilityState).toEqual({ expanded: false });
  expect(words(one('change-row-chg-1'))).toContain('Say why a run stopped');
  expect(words(one('change-row-chg-1'))).toContain('say-why');
  expect(words(one('change-row-chg-1'))).toContain('Checking');
  await press('change-row-chg-1');
  await press(`change-row-${rows()[0]}`);
  expect(pushed).toEqual(['/change/chg-1', '/pr/acme/app/7']);
  await press('changes-group-closed');
  expect(rows()).toContain('chg-3');
  await press('changes-group-check');
  expect(rows()).not.toContain('chg-1');
});

test('the title counts what is still on its way, however many older ones are held', async () => {
  answers['codeChanges:list'] = [row(1), row(2), ...Array.from({ length: 30 }, (_, i) => landed(100 + i, NOW - DAY - i))];
  await open();
  expect(words(one('changes-header-count'))).toBe('2');
});

test('while some of it is still being read, the rows held are drawn with a quiet sign beside the title', async () => {
  answers['codeChanges:list'] = [row(1)];
  reading.add('checkouts:forTeam');
  await open();
  expect(rows()).toEqual(['chg-1']);
  expect(has('changes-more-coming')).toBe(true);
});

test('some of it unreadable, Try again beside the note reads what failed and leaves the rows', async () => {
  answers['codeChanges:list'] = [row(1)];
  answers['workflow_runs:shippingRuns'] = new Error('down');
  await open();
  expect(rows()).toEqual(['chg-1']);
  answers['workflow_runs:shippingRuns'] = { runs: [], shippers: [] };
  await press('changes-partial-retry');
  expect([has('changes-partial'), rows()]).toEqual([false, ['chg-1']]);
});

test('a row gives its facts whole, the pull request and the task before a repository, and a branch only without a number', async () => {
  set({ tasks: { t3: { _id: 't3', short_id: 'ct-3', title: 'The task', workspace: WS } } });
  answers['codeChanges:list'] = [row(1, { pr_number: 12, branch: 'feat/a-long-branch', task_id: 't3' }), row(2, { repository: 'acme/other', branch: 'say-why' })];
  await open();
  expect(words(one('change-row-chg-1'))).toContain('chg-1 · #12 · ct-3 · app');
  expect(words(one('change-row-chg-2'))).toContain('chg-2 · other · say-why');
});

test('Mine, a repository and a task narrow it, and the list opens on them next time', async () => {
  answers['codeChanges:list'] = [row(1, { title: 'Mine here' }), row(2, { user_id: 'u_other' }), row(3, { repository: 'acme/other', task_id: 't3' })];
  const tasks = { t3: { _id: 't3', short_id: 'ct-3', title: 'The task', workspace: WS } };
  set({ tasks });
  await open();
  expect(rows().sort()).toEqual(['chg-1', 'chg-2', 'chg-3']);
  expect(has('changes-clear')).toBe(false);
  await press('changes-mine');
  expect(rows().sort()).toEqual(['chg-1', 'chg-3']);
  await pick('changes-repository', /other/);
  expect(rows()).toEqual(['chg-3']);
  await reopen();
  expect(rows()).toEqual(['chg-3']);
  await press('changes-clear');
  expect(rows()).toHaveLength(3);
  set({ tasks });
  await reopen();
  expect(rows()).toHaveLength(3);
});

test('a task narrows it by its name', async () => {
  set({ tasks: { t3: { _id: 't3', short_id: 'ct-3', title: 'The task', workspace: WS } } });
  answers['codeChanges:list'] = [row(1), row(3, { task_id: 't3' })];
  await open();
  await pick('changes-task', /The task/);
  expect(rows()).toEqual(['chg-3']);
});

test('an address opens the list on its filters; filtered to nothing says so and offers the way out', async () => {
  answers['codeChanges:list'] = [row(1, { user_id: 'u_other' })];
  await open({ mine: '1' });
  expect(rows()).toEqual([]);
  await until('changes-none-match');
  expect(words(one('changes-none-match'))).toContain('No changes match');
  await press('changes-none-clear');
  expect(rows()).toEqual(['chg-1']);
});

test('while an older read is on its way nothing says there is no match; a group the reader opened stays, and says none', async () => {
  // A full first read, so what shipped before it is still to be asked for.
  answers['codeChanges:list'] = Array.from({ length: 100 }, (_, i) => row(i + 1, { user_id: 'u_other' }));
  answers['codeChanges:finished'] = new Promise(() => {});
  await open({ mine: '1' });
  expect([has('changes-looking'), has('changes-none-match'), has(/^changes-group-/)]).toEqual([true, false, false]);
  await reset(); resetCodeChangeRechecks(); quiet();
  answers['codeChanges:list'] = Array.from({ length: 100 }, (_, i) => row(i + 1, { user_id: 'u_other' }));
  await open({ mine: '1' });
  await until('changes-none-match');
  expect(has('changes-none-match')).toBe(true);
  await press('changes-group-closed');
  for (let i = 0; i < 20 && one('changes-group-closed')?.props.accessibilityLabel !== 'Closed, 0'; i++) await during(() => {});
  expect(one('changes-group-closed')!.props.accessibilityLabel).toBe('Closed, 0');
  expect(one('changes-group-closed')!.props.accessibilityState).toEqual({ expanded: true });
});

test('a landing whose deploy is still being read holds the place and claims nothing', async () => {
  answers['deployTargets:view'] = { targets: [{ _id: 't1', name: 'web', repository: 'acme/app', policy: 'auto', queue: { groups: [] } }] };
  answers['codeChanges:list'] = [landed(1, NOW - 60 * MIN)];
  reading.add('codeChanges:standing');
  await open();
  expect([has('change-row-chg-1-reading'), has('change-row-chg-1-now')]).toEqual([true, false]);
  expect(one('change-row-chg-1-reading')!.props.accessibilityLabel).toBe('Still being read');
});

test("Mine means nothing in one's own workspace, and is kept for the team's list", async () => {
  const ui = () => (useInboxStore.getState().clientState as any).ui;
  const { clientState } = useInboxStore.getState() as any;
  const mine = row(1, { workspace: `user:${VIEWER_ID}`, repository: 'acme/app' });
  answers['codeChanges:list'] = [mine, { ...row(2, { workspace: `user:${VIEWER_ID}`, user_id: 'u_other', repository: 'acme/other' }) }];
  set({ clientState: { ...clientState, ui: { ...clientState.ui, active_team_id: null, page_filters: { changes: 'mine=1' } } } });
  await open();
  expect(rows().sort()).toEqual(['chg-1', 'chg-2']);
  expect([has('changes-mine'), has('changes-clear')]).toEqual([false, false]);
  await pick('changes-repository', /other/);
  expect(rows()).toEqual(['chg-2']);
  expect(ui().page_filters.changes).toContain('mine=1');
  set({ clientState });
});

test('a row keeps its age at its edge, and leaves out the task the list is narrowed to', async () => {
  set({ tasks: { t3: { _id: 't3', short_id: 'ct-3', title: 'The task', workspace: WS } } });
  answers['codeChanges:list'] = [row(3, { task_id: 't3', branch: 'say-why' }), row(4)];
  await open();
  expect(words(one('change-row-chg-3-age'))).toBe('3m');
  expect(words(one('change-row-chg-3'))).toContain('chg-3 · ct-3 · say-why');
  await pick('changes-task', /The task/);
  expect(words(one('change-row-chg-3'))).toContain('chg-3 · say-why');
});

test('shipped shows its newest, then what is held, then pages back until there is no more; a failed page says so', async () => {
  answers['codeChanges:list'] = Array.from({ length: 100 }, (_, i) => landed(i + 1, NOW - (i + 1) * 60 * MIN));
  answers['codeChanges:finished'] = new Error('down');
  await open();
  expect(rows()).toHaveLength(25);
  expect(one('changes-group-shipped')!.props.accessibilityLabel).toBe('Shipped, 100+');
  for (let i = 0; i < 3; i++) await press('changes-more-shipped');
  expect(rows()).toHaveLength(100);
  await press('changes-more-shipped');
  expect(one('changes-more-shipped')!.props.accessibilityLabel).toContain('Try again');
  answers['codeChanges:finished'] = { page: [landed(200, NOW - 90 * DAY)], isDone: true, continueCursor: 'x' };
  await press('changes-more-shipped');
  for (let i = 0; i < 20 && rows().length < 101; i++) await during(() => {});
  expect(rows()).toHaveLength(101);
  expect(rows().at(-1)).toBe('chg-200');
  expect(has('changes-more-shipped')).toBe(false);
});

test('cold it draws a wait, empty it says so, and unread it says that and reads again on a press', async () => {
  reading.add('codeChanges:list');
  await open();
  expect(has('changes-loading')).toBe(true);
  expect(words()).not.toContain('No changes yet');
  await reset(); quiet();
  await open();
  await until('changes-empty');
  expect(words(one('changes-empty'))).toBe('No changes yet');
  await reset(); quiet();
  delete answers['codeChanges:list'];
  await open();
  await until('changes-error');
  expect(words(one('changes-error'))).toContain("Changes can't be read right now");
  answers['codeChanges:list'] = [row(1)];
  await press('changes-retry');
  expect(rows()).toEqual(['chg-1']);
});

test('the records answering last, no drawing says there are none before the store holds them', async () => {
  for (const [address, none] of [[{}, 'changes-empty'], [{ mine: '1' }, 'changes-none-match']] as const) {
    await reset(); resetCodeChangeRechecks(); quiet();
    params.value = address;
    reading.add('codeChanges:list');
    answers['codeChanges:list'] = [row(1)];
    // One change of someone else's is held, so with Mine on the list is filtered to nothing.
    if ('mine' in address) set({ codeChanges: { c2: { ...row(2, { user_id: 'u_other' }), _id: 'c2' } } });
    let draw = () => {};
    const drawn: boolean[] = [];
    const Screen = () => {
      const [, again] = React.useState(0);
      draw = () => again((n) => n + 1);
      return <React.Profiler id="changes" onRender={() => { if (watching) drawn.push(has(none)); }}><ChangesScreen /></React.Profiler>;
    };
    let watching = false;
    await show(<Screen />);
    watching = true;
    await during(() => { reading.delete('codeChanges:list'); draw(); });
    for (let i = 0; i < 6; i++) await during(() => {});
    expect(rows()).toEqual(['chg-1']);
    expect([drawn.length > 0, drawn.includes(true)]).toEqual([true, false]);
  }
});

test('a server with none of these functions still draws what the store holds, and says what it could not read', async () => {
  for (const k of Object.keys(answers)) delete answers[k];
  set({ codeChanges: { c1: { ...landed(1, NOW - DAY), _id: 'c1' } } });
  await open();
  expect(rows()).toEqual(['chg-1']);
  expect(has('changes-partial')).toBe(true);
  expect(one('changes-partial-retry')).toBeTruthy();
  expect(has(/^changes-more-/)).toBe(false);
});

// ── the rows other screens link a change by ──────────────────────────────────

test('a linked change is one row under Changes, with where it stands, and opens it', async () => {
  answers['codeChanges:get'] = changeAnswer(1, { workspace: WS, title: 'Say why it stopped', landed_at: NOW, landed_sha: 'ddddddd4', deploys: false, reach_read: 'read' });
  await show(<LinkedChanges changes={[{ short_id: 'chg-1', title: 'Before it is read' }]} />);
  expect(words(one('linked-changes'))).toContain('Say why it stopped');
  expect(words(one('change-row-chg-1-now'))).toContain('Landed');
  await press('change-row-chg-1');
  expect(pushed).toEqual(['/change/chg-1']);
});

test('until it is read a linked change goes by what the screen knows, and says nothing of where it stands', async () => {
  reading.add('codeChanges:get');
  await show(<LinkedChanges changes={[{ short_id: 'chg-1', title: 'What the run calls it' }]} />);
  expect(words(one('change-row-chg-1'))).toContain('What the run calls it');
  expect(has('change-row-chg-1-now')).toBe(false);
});

test('a change this reader may not see leaves no row and no heading, and none draws nothing', async () => {
  answers['codeChanges:get'] = null;
  await show(<LinkedChanges changes={[{ short_id: 'chg-1', title: 'Hidden' }]} />);
  expect(words()).toBe('');
  await reset();
  await show(<LinkedChanges changes={[]} />);
  expect(words()).toBe('');
});

test('of several, the ones this reader may not see are neither drawn nor counted, and with none left nothing is', async () => {
  set({ codeChanges: { a: row(1) } });
  reading.add('codeChanges:get');
  answers['codeChanges:get'] = null;
  await show(<LinkedChanges changes={[{ short_id: 'chg-1' }, { short_id: 'chg-2', title: 'Hidden' }, { short_id: 'chg-3', title: 'Hidden' }]} />);
  expect(words(one('linked-changes'))).toContain('Changes · 3');
  await reset();
  answers['codeChanges:get'] = null;
  await show(<LinkedChanges changes={[{ short_id: 'chg-2', title: 'Hidden' }, { short_id: 'chg-3', title: 'Hidden too' }]} />);
  expect([words(), has('linked-changes')]).toEqual(['', false]);
  await reset();
  const seen = changeAnswer(1, { workspace: WS, title: 'Say why it stopped' });
  answers['codeChanges:get'] = (args: object) => (Object.values(args).includes('chg-1') ? seen : null);
  await show(<LinkedChanges changes={[{ short_id: 'chg-1' }, { short_id: 'chg-2', title: 'Hidden' }]} />);
  expect(words(one('linked-changes'))).toMatch(/^Changes(?! ·)/);
  expect(words()).not.toContain('Hidden');
});

test('a linked change known only by its landing says it is on main, with no track of stages nobody read', async () => {
  set({ codeChanges: { a: landed(1, NOW) } });
  await show(<LinkedChanges changes={[{ short_id: 'chg-1' }]} />);
  expect(words(one('change-row-chg-1-now'))).toContain('On main');
  expect(one('change-row-chg-1-now')!.findAll((n) => n.props.name === 'GitMerge').length).toBeGreaterThan(0);
});

test('several linked changes are counted, in the order given', async () => {
  set({ codeChanges: { a: row(1), b: row(2) } });
  reading.add('codeChanges:get');
  await show(<LinkedChanges changes={[{ short_id: 'chg-2' }, { short_id: 'chg-1' }]} />);
  expect(words(one('linked-changes'))).toContain('Changes · 2');
  expect(rows()).toEqual(['chg-2', 'chg-1']);
});

test("a task's runs that no change holds each open their own screen", async () => {
  await show(<LooseRuns runs={[run(1) as any]} />);
  await press(/^task-run-/);
  expect(pushed).toEqual([`/run/${run(1)._id}`]);
});

test('with no change at all, or none readable, a target still opens the targets', async () => {
  answers['deployTargets:view'] = { targets: [{ _id: 't1', name: 'web', repository: 'acme/app', policy: 'auto', queue: { groups: [] } }] };
  for (const [changes, said] of [[[], 'changes-empty'], [new Error('down'), 'changes-error']] as const) {
    answers['codeChanges:list'] = changes;
    await open();
    await until(said);
    expect([has(said), has('changes-target-web')]).toEqual([true, true]);
    await press('changes-target-web');
    expect(pushed.at(-1)).toBe('/deploys');
    await reopen();
  }
});
