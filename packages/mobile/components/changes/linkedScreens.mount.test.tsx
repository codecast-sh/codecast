// The screens a change is linked from (docs/architecture/changes.md CH13): the task, the run, the pull request, the
// commit and the deploy each show it as a row that opens it, from the change the store holds, and none of them shows a
// heading when there is no change.
// Run: cd packages/mobile && bun test --isolate components/changes/linkedScreens.mount.test.tsx
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { changeAnswer, changeRow, checkingRun } from '../../../web/test-helpers/codeChanges';
import { actionAnswer, actions, answers, choose, fixtureId, has, one, params, popups, press, pushed, reset, set, show, TEAM_ID, VIEWER_ID, words } from './changeScreens.testkit';

mock.module('@/components/flow/FlowContext', () => ({ FlowContext: () => React.createElement('View', { testID: 'flow-context' }) }));

const NOW = Date.now();
const WS = `team:${TEAM_ID}`;
const SHA = 'ddddddd4444eeee5555ffff6666aaaa7777bbbb0';
const TASK = fixtureId('tskone');
const RUN = fixtureId('runone');
const PR = fixtureId('prone');
const DP = fixtureId('depone');

const change = changeRow(1, { workspace: WS, user_id: VIEWER_ID, title: 'Say why it stopped', task_id: TASK, pr_number: 12, landed_at: NOW, landed_sha: SHA, landed_shas: [SHA], updated_at: NOW });
const run = { _id: RUN, workflow_id: fixtureId('wfone'), workflow_name: 'change', workflow_slug: 'change', status: 'completed', user_id: VIEWER_ID, created_at: NOW - 9e5, updated_at: NOW - 1e5, node_statuses: [], task_id: TASK, change_id: change._id, change_short_id: 'chg-1', workspace: WS };
const task = { _id: TASK, short_id: 'ct-7', title: 'Stops say why', status: 'in_progress', priority: 'medium', workspace: WS, created_at: NOW, updated_at: NOW, files_changed: ['src/a.ts'] };
const pull = { _id: PR, repository: 'acme/app', number: 12, title: 'Say why', state: 'open', head_ref: 'say-why', base_ref: 'main', head_sha: SHA, body: '', created_at: NOW, updated_at: NOW };
const commit = { _id: fixtureId('comone'), sha: SHA, repository: 'acme/app', message: 'Say why it stopped', timestamp: NOW, author_name: 'Fixture', files_changed: 1, insertions: 1, deletions: 0 };
const deploy = { _id: DP, short_id: 'dp-1', repository: 'acme/app', target: 'web', status: 'live', sha: SHA, workspace: WS, created_at: NOW, commit_rows: [{ sha: SHA, subject: 'Say why it stopped', at: NOW }] };

type Case = { says: string; /** What links it, where that is not a row. */ row?: string; params: Record<string, string>; hold: Record<string, unknown>; load: () => Promise<{ default: React.ComponentType }> };
const SCREENS: Record<string, Case> = {
  task: { says: 'Stops say why', params: { id: 'ct-7' }, hold: { tasks: { [TASK]: task } }, load: () => import('../../app/task/[id]') },
  run: { says: 'change', row: 'run-change', params: { id: RUN }, hold: { workflowRuns: { [RUN]: run }, tasks: { [TASK]: task } }, load: () => import('../../app/run/[id]') },
  'pull request': { says: 'say-why → main', params: { owner: 'acme', repo: 'app', number: '12' }, hold: { pullRequests: { [PR]: pull } }, load: () => import('../../app/pr/[owner]/[repo]/[number]') },
  commit: { says: 'Say why it stopped', params: { owner: 'acme', repo: 'app', sha: SHA }, hold: { commits: { [commit._id]: commit } }, load: () => import('../../app/commit/[owner]/[repo]/[sha]') },
  deploy: { says: 'web', params: { id: 'dp-1' }, hold: { teamDeploys: { [DP]: deploy } }, load: () => import('../../app/deploy/[id]') },
};

const serve = () => Object.assign(answers, {
  'pull_requests:getPRByNumber': pull, 'commits:webGet': commit, 'workflow_runs:get': run, 'tasks:webGet': task,
});
beforeEach(reset);
afterAll(reset);

for (const [name, s] of Object.entries(SCREENS)) {
  test(`the ${name} screen links its change, which opens`, async () => {
    const Screen = (await s.load()).default;
    serve();
    answers['codeChanges:get'] = changeAnswer(1, { ...change });
    params.value = s.params;
    set({ ...s.hold, codeChanges: { [change._id]: change } });
    await show(<Screen />);
    const row = s.row ?? 'change-row-chg-1';
    expect(words(one(row))).toContain('Say why it stopped');
    await press(row);
    expect(pushed).toEqual(['/change/chg-1']);
  });
  test(`the ${name} screen with no change says nothing of one`, async () => {
    const Screen = (await s.load()).default;
    serve();
    if (name === 'run') answers['workflow_runs:get'] = { ...run, change_id: undefined, change_short_id: undefined };
    params.value = s.params;
    set(name === 'run' ? { ...s.hold, workflowRuns: { [RUN]: { ...run, change_id: undefined, change_short_id: undefined } } } : s.hold);
    await show(<Screen />);
    expect(has('linked-changes')).toBe(false);
    // It drew its own subject, so the absence means something.
    expect(words()).toContain(s.says);
  });
}

test("a run's screen is named by which attempt it is, under the change it ships", async () => {
  const Screen = (await SCREENS.run!.load()).default;
  serve();
  const older = { ...run, _id: fixtureId('runzero'), created_at: NOW - 9e6 };
  answers['codeChanges:get'] = changeAnswer(1, { ...change, runs: [run, older] as any });
  params.value = { id: RUN };
  set({ ...SCREENS.run!.hold, codeChanges: { [change._id]: change } });
  await show(<Screen />);
  expect(words()).toContain('Attempt 2 of 2');
  expect(words().split('Say why it stopped')).toHaveLength(2);
});

test('the pull request is merged and reviewed from its own screen while it is open, and not once it is closed', async () => {
  const Screen = (await SCREENS['pull request']!.load()).default;
  serve();
  params.value = SCREENS['pull request']!.params;
  set(SCREENS['pull request']!.hold);
  await show(<Screen />);
  expect([has('pull-merge'), has('pull-approve')]).toEqual([true, true]);
  await reset();
  serve();
  const shut = { ...pull, state: 'closed' };
  answers['pull_requests:getPRByNumber'] = shut;
  params.value = SCREENS['pull request']!.params;
  set({ pullRequests: { [PR]: shut } });
  await show(<Screen />);
  expect([has('pull-merge'), has('pull-approve')]).toEqual([false, false]);
});

test("the task's status and priority come before its changes and its runs", async () => {
  const Screen = (await SCREENS.task!.load()).default;
  serve();
  answers['codeChanges:get'] = changeAnswer(1, { ...change });
  params.value = SCREENS.task!.params;
  set({ ...SCREENS.task!.hold, codeChanges: { [change._id]: change } });
  await show(<Screen />);
  const said = words();
  expect(said.indexOf('Medium')).toBeGreaterThan(-1);
  expect(said.indexOf('Medium')).toBeLessThan(said.indexOf('Say why it stopped'));
});

const TOKEN = '1a221088-1fc3-48c8-a814-71119676adf0';
test('a public link that could not be read says so and reads again; one that opens goes to the change with its token', async () => {
  mock.module('@/lib/auth', () => ({ useAuth: () => ({ isAuthenticated: true }) }));
  const Screen = (await import('../../app/share/[...share]')).default;
  params.value = { share: ['change', TOKEN] } as any;
  answers['codeChanges:getShared'] = new Error('down');
  await show(<Screen />);
  expect(words(one('share-failed'))).toBe("This change didn't load");
  answers['codeChanges:getShared'] = { short_id: 'chg-1', title: 'Say why it stopped' };
  await press('share-retry');
  expect(pushed).toEqual([`replace /change/chg-1?share=${TOKEN}`]);
});

test('a merge its Ship card holds leads to that card in one press, from its review and from a refusal', async () => {
  const Screen = (await SCREENS['pull request']!.load()).default;
  const DEC = fixtureId('decone');
  const open = { ...change, landed_at: undefined, landed_sha: undefined, landed_shas: undefined };
  const held = checkingRun(RUN, { status: 'paused', gate_node_id: 'gate', gate_decision_id: DEC, gate_decision_status: 'pending' });
  const card = { _id: DEC, short_id: 'sd-9', question: 'Ship the new stop reasons?', status: 'pending', options: [{ label: 'Ship' }, { label: 'No' }], asked_user_ids: [VIEWER_ID], created_at: NOW };
  const page = async (decision: typeof card | null) => {
    serve();
    answers['codeChanges:get'] = changeAnswer(1, { ...open, runs: [held], decision });
    params.value = SCREENS['pull request']!.params;
    set({ ...SCREENS['pull request']!.hold, codeChanges: { [change._id]: open } });
    await show(<Screen />);
    await press('pull-merge');
  };
  await page(card);
  const review = popups.at(-1) as any;
  expect(review.message).toContain('Ship the new stop reasons?');
  expect(review.buttons.map((b: any) => b.text)).toEqual(['Not now', 'Open the card']);
  await choose('Open the card');
  expect([pushed, actions.filter((a) => a.name === 'prCli:merge')]).toEqual([['/decisions/sd-9'], []]);

  // What the card asks is not in the reader's rows, so the server says no first.
  await reset();
  actionAnswer.by['prCli:merge'] = { merged: false, error: 'not merged: answer its card first' };
  await page(null);
  await choose('Merge into main');
  expect((popups.at(-1) as any).message).toBe('not merged: answer its card first');
  await choose('Open the card');
  expect(pushed).toEqual([`/decisions/${DEC}`]);
});
