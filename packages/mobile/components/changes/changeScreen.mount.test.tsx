// app/change/[id] in every state a change can be in (docs/architecture/changes.md CH12), over the real store and hooks
// with answers shaped as codeChanges.get sends them: where it stands and the one thing to do, the card that waits on
// the reader, what each stage opens to, the code, the edits, the reply, the public link and a Drop through its review.
// Run: cd packages/mobile && bun test --isolate components/changes/changeScreen.mount.test.tsx
import { afterAll, beforeEach, expect, test } from 'bun:test';
import React from 'react';
import { CHANGE_NOW, changeAnswer, changeRow, checkingRun } from '../../../web/test-helpers/codeChanges';
import { BASE, DEC, PR, SES, SHA, WS, at, card, deploy, ended, file, gate, landed, pressed, pull, reach, session, writer } from './changeScreens.fixtures';
import { acted, actionAnswer, actions, all, answers, choose, during, fixtureId, has, keyboardMoves, one, params, popups, press, pushed, reading, reset, sent, set, shares, show, spy, TEAM_ID, typeIn, useInboxStore, VIEWER_ID, words } from './changeScreens.testkit';

const { default: ChangeScreen } = await import('../../app/change/[id]');
type Detail = Parameters<typeof changeAnswer>[1];

beforeEach(reset);
afterAll(reset);

const open = (id = 'chg-1', more: Record<string, string> = {}) => { params.value = { id, ...more }; return show(<ChangeScreen />); };
const page = (over: Detail = {}) => { answers['codeChanges:get'] = changeAnswer(1, { workspace: WS, title: 'Say why it stopped', ...over }); return open(); };

const STAGES = ['work', 'check', 'land', 'deploy', 'live'];
const now = () => { const n = one('change-now'); return n ? `${n.props.accessibilityLabel.split(',')[0]} ${n.props.style[0].color}` : null; };
const isOpen = () => STAGES.filter((s) => one(`change-stage-detail-${s}`));
const act = () => { const n = one(/^change-act-/); return n ? String(n.props.testID).slice('change-act-'.length) : null; };
const openMenu = async () => { await press('object-menu'); return (popups.at(-1) as any).items.map((i: any) => i.label) as string[]; };

type State = { over: Detail; now: string; open: string[]; act?: string | null; says?: string[]; never?: string[] };
const STATES: Record<string, State> = {
  'no run yet, and a session is on it': { over: { writers: [writer()], writer: session }, now: 'Editing <yellow>', open: ['work'], says: ['Fix the stop'] },
  'named, and nobody has started': { over: { started_at: undefined, repository: undefined }, now: 'Not started <textMuted>', open: [], never: ['Code'] },
  'at its checks': { over: { runs: [checkingRun('r1')] }, now: 'Checking <yellow>', open: ['check'] },
  'at its review': { over: { runs: [at('review')] }, now: 'Reviewing <yellow>', open: ['check'] },
  'landing': { over: { runs: [at('land')] }, now: 'Landing <yellow>', open: ['land'] },
  'sent back by its run': { over: { runs: [at('fix', { waiting_on_session: { node_id: 'ci', conversation_id: SES, since: CHANGE_NOW } })], writer: session }, now: 'Fixing <orange>', open: ['check'], act: 'session' },
  'sent back by a reviewer on its pull request': { over: { pr_number: 12, pr: pull({ review_decision: 'CHANGES_REQUESTED', checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }] }) }, now: 'Changes asked <orange>', open: ['check'], act: 'pull', says: ['Open #12'] },
  'stopped at its checks': { over: { runs: [ended('Stopped: CI failed on this change')], writer: session }, now: 'Stopped <red>', open: ['check'], act: 'attempt' },
  'stopped by a person': { over: { runs: [ended('Cancelled by user')] }, now: 'Stopped by someone <textMuted>', open: ['check'], act: 'attempt' },
  'landing unknown': { over: { runs: [at('land', { status: 'failed', fail_reason: 'Stopped: It is not known whether this run landed the change' })] }, now: 'Landing unknown <textDim>', open: ['land'], act: 'attempt' },
  'ready to land, with only a pull request': { over: { pr_number: 12, pr: pull({ review_decision: 'APPROVED', checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }] }) }, now: 'Ready to land <blue>', open: [], act: null, says: ['Merge'] },
  'landed, and its deploy is going out': { over: { ...landed, reach: reach('going_out') }, now: 'Deploying <yellow>', open: ['deploy'], says: ['web'] },
  'its deploy failed': { over: { ...landed, reach: reach('failed', { deploy: { ...deploy(1, 'failed'), note: 'The health check answered 503' } }) }, now: 'Deploy failed <red>', open: ['deploy'], act: 'deploy', says: ['The health check answered 503'] },
  'landed, and nothing deploys it': { over: { ...landed, deploys: false }, now: 'Landed <green>', open: ['land'], says: ['ddddddd'] },
  'live': { over: { ...landed, reach: reach('live') }, now: 'Live <green>', open: [], act: null },
  'reverted': { over: { ...landed, reach: reach('live'), reverted_at: CHANGE_NOW, reverted_sha: BASE, later: [{ kind: 'reverted', sha: BASE, at: CHANGE_NOW, change: { short_id: 'chg-7', title: 'Put it back' } }] }, now: 'Reverted <orange>', open: ['live'], act: null, says: ['Reverted by chg-7 Put it back'] },
  'dropped': { over: { closed_at: CHANGE_NOW, closed_note: 'One box finds both.' }, now: 'Dropped <textDim>', open: ['work'], act: null, says: ['One box finds both.'] },
  'a landing whose deploys could not be read': { over: { ...landed, reach_read: 'unreadable' }, now: 'On main <textMuted>', open: ['deploy'] },
  'a run the reader may not see is on it': { over: { runs: [{ private: true, live: true }] }, now: 'Unknown <textDim>', open: ['check'], says: ['A private attempt, still going'], act: null },
  'a private pull request': { over: { pr_number: 12, pr: { private: true } }, now: 'Unknown <textDim>', open: ['check'], says: ['#12'], act: null },
};
for (const [name, s] of Object.entries(STATES)) {
  test(name, async () => {
    await page(s.over);
    expect(now()).toBe(s.now);
    expect(isOpen()).toEqual(s.open);
    if (s.act !== undefined) expect(act()).toBe(s.act);
    for (const w of s.says ?? []) expect(words()).toContain(w);
    for (const w of s.never ?? []) expect(words()).not.toContain(w);
    // Whatever the state: one title, five stages, one action at most, and each stage says whether it is open.
    expect(all('change-title')).toHaveLength(1);
    expect(all(/^change-stage-press-/).map((n) => n.props.testID.slice(19))).toEqual(STAGES);
    expect(all(/^change-act-/).length).toBeLessThanOrEqual(1);
    for (const n of all(/^change-stage-press-/)) {
      const id = n.props.testID.slice(19);
      if (n.props.disabled) expect(isOpen()).not.toContain(id);
      else expect(n.props.accessibilityState.expanded).toBe(isOpen().includes(id));
    }
    // A stage never opens on nothing.
    for (const id of STAGES) {
      if (!isOpen().includes(id) && !one(`change-stage-press-${id}`)!.props.disabled) await press(`change-stage-press-${id}`);
      const detail = one(`change-stage-detail-${id}`);
      if (detail) expect([id, words(detail).trim().length > 0 || detail.findAll((n) => n.type === ('RelativeTime' as never)).length > 0]).toEqual([id, true]);
    }
    // A landed or closed change has nothing to drop.
    expect((await openMenu()).includes('Drop')).toBe(!s.over!.landed_at && !s.over!.closed_at);
  });
}

// ── what waits on the reader ─────────────────────────────────────────────────


test("a card that is the reader's leads the screen, answerable there, and only once", async () => {
  set({ sessionDecisions: { [DEC]: card() }, decisionDetails: { [DEC]: { _id: DEC, decision: card() } } });
  await page({ runs: [at('gate', gate)], decision: card() as any });
  expect(now()).toBe('Your call <blue>');
  expect(all('decision-card').map((n) => n.props.decisionRef)).toEqual([DEC]);
  expect(has('change-waits')).toBe(true);
  // The attempt it waits in says the same of whose turn it is as the head does.
  expect(words(one('change-attempt'))).toContain('your call');
  expect(act()).toBeNull();
  expect(has('change-card')).toBe(false);
});

test("someone else's card is a row in Land, the stage it holds, and opens the card", async () => {
  const other = card({ asked_user_ids: ['someone'] });
  set({ decisionDetails: { [DEC]: { _id: DEC, decision: other } } });
  await page({ runs: [at('gate', gate)], decision: other as any });
  expect(now()).toBe("Someone's call <textMuted>");
  expect(has('change-waits')).toBe(false);
  expect(words(one('change-stage-detail-land'))).toContain('Ship the new stop reasons?');
  await press('change-card');
  expect(pushed).toEqual([`/decisions/${DEC}`]);
});

test('one teammate was asked, so the call is theirs by name', async () => {
  const other = card({ asked_user_ids: ['dana'] });
  set({ decisionDetails: { [DEC]: { _id: DEC, decision: other } }, teamMembers: [{ _id: 'dana', name: 'Dana Ruiz', roster_team: WS.slice(5) }] });
  await page({ runs: [at('gate', gate)], decision: other as any });
  expect(now()).toBe("Dana Ruiz's call <textMuted>");
});

test('a card put away unanswered ends its run, so the change says it stopped and offers to ship again', async () => {
  const run = at('gate', { ...gate, workflow_name: 'change' });
  set({ workflowRuns: { r1: { ...run, workspace: WS } }, sessionDecisions: { [DEC]: card({ status: 'dismissed' }) } });
  await page({ runs: [run], decision: card() as any, writer: session });
  expect(now()).toBe('Stopped by someone <textMuted>');
  expect(has('change-waits')).toBe(false);
  expect(act()).toBe('again');
});

test('one whose run stopped says who has it, and opens that session', async () => {
  await page({ runs: [{ ...ended('Stopped: CI failed on this change'), owed: { why: 'A new session has it', session } }] });
  expect(words(one('change-next'))).toBe('A new session has it');
  await press('change-next');
  expect(pushed).toEqual([`/session/${session.conversation_id}`]);
});

test('one that waits names what it waits for once, in the ink of a wait', async () => {
  await page({ runs: [{ ...ended('Stopped: CI failed on this change'), owed: { why: 'Waits for ct-77', by: 'blocked', session } }] });
  expect(words(one('change-next'))).toContain('Waits for');
  expect(now()).toBe('Stopped <textMuted>');
});

test('why a run stopped is said once: by the station that gave the reason', async () => {
  await page({ runs: [ended('Stopped: CI failed on this change', { node_statuses: [{ node_id: 'ci', label: 'Local CI', status: 'failed', outcome: 'failure', started_at: CHANGE_NOW - 9e5, completed_at: CHANGE_NOW, result_preview: 'CI failed on this change' }] })] });
  expect(words(one('change-stage-detail-check')).split('CI failed on this change')).toHaveLength(2);
});

test('live says when it went live', async () => {
  await page({ ...landed, reach: reach('live') });
  expect(one('change-now-at')!.props.timestamp).toBe(CHANGE_NOW);
});

test('reverted, a target is on the version without it, or still on it until the revert goes out: never a check', async () => {
  const taken = (now: string) => { const r = reach('live'); return { ...landed, reverted_at: CHANGE_NOW, reach: { ...r, targets: r.targets.map((x: any) => ({ ...x, now: deploy(2, 'live', now) })) } }; };
  await page(taken(BASE));
  expect(words(one('change-live-web'))).toContain(`back on${BASE.slice(0, 7)}`);
  await reset();
  await page(taken(SHA));
  expect(words(one('change-live-web'))).toContain(`still on${SHA.slice(0, 7)}`);
  expect(one('change-live-web')!.findAll((n) => n.props.name === 'check')).toHaveLength(0);
});

test('an answered card is a row in Land', async () => {
  await page({ ...landed, reach: reach('live'), runs: [at('land', { status: 'completed', gate_decision_id: DEC, gate_decision_status: 'answered' })] });
  await press('change-stage-press-land');
  await press('change-card-answered');
  expect(pushed).toEqual([`/decisions/${DEC}`]);
});

// ── the now's one action ─────────────────────────────────────────────────────

test('a stop that names its station goes on from there after its review, for the person whose run it is; anyone else opens the attempt', async () => {
  const cut = (user_id: string) => ended('Stopped: the station was cut off', { stop_station: 'ci', user_id });
  await page({ runs: [cut(VIEWER_ID)] });
  expect(words(one('resume-at'))).toMatch(/^Resume at /);
  await press('resume-at');
  expect(popups.at(-1)!.kind).toBe('alert');
  await reset();
  await page({ runs: [cut('someone')] });
  expect(has('resume-at')).toBe(false);
  await press('change-act-attempt');
  expect(pushed).toEqual(['/run/r1']);
});

test('a run its person stopped is shipped again through the same flow, once its own row is read', async () => {
  const run = ended('Cancelled by user', { workflow_name: 'change' });
  set({ workflowRuns: { r1: { ...run, workspace: WS } } });
  await page({ runs: [run], writer: session });
  expect(words(one('change-act-again'))).toBe('Ship again');
});

test('its actions open screens of this app: the session, the deploy, the pull request', async () => {
  await page({ runs: [at('fix', { waiting_on_session: { node_id: 'ci', conversation_id: SES, since: CHANGE_NOW } })], writer: session });
  await press('change-act-session');
  await reset();
  await page({ ...landed, reach: reach('failed') });
  await press('change-act-deploy');
  expect(pushed).toEqual(['/deploy/dp-1']);
});

// ── the stages ───────────────────────────────────────────────────────────────

test('a pull request sent back says who asked for changes and what they asked', async () => {
  await page({ pr_number: 12, pr: pull({ review_decision: 'changes_requested', reviews: [{ _id: 'v1', by: 'priya-gh', state: 'changes_requested', text: 'Name the unit', url: 'https://github.com/x/1', at: CHANGE_NOW - 9e6 }, { _id: 'v2', by: 'sam-gh', state: 'approved', at: CHANGE_NOW - 6e6 }] }), runs: [] });
  expect(words(one('change-review-changes_requested'))).toBe('Changes askedName the unitpriya-gh');
  expect(words(one('change-review-approved'))).toBe('Approvedsam-gh');
});

test('Check holds the attempts, the checks, the findings and the notes that belong to it', async () => {
  await page({
    pr_number: 12, pr: pull({ checks: [{ name: 'unit', status: 'completed', conclusion: 'failure' }, { name: 'lint', status: 'completed', conclusion: 'success' }] }),
    runs: [checkingRun('r2', { created_at: CHANGE_NOW }), ended('Stopped: CI failed', { _id: 'r1' }), { private: true, live: false }],
    findings: [{ _id: 'f2', content: 'Name it plainly', resolved: true, disposition: 'fixed', created_at: CHANGE_NOW + 1 }, { _id: 'f1', content: 'The count is off by one', file_path: 'src/stop.ts', line_number: 4, severity: 'high', resolved: false, created_at: CHANGE_NOW }],
    notes: [{ _id: 'n1', kind: 'review', text: 'Reads well now', created_at: CHANGE_NOW, author: null, session }, { _id: 'n2', kind: 'blocker', text: 'Waiting on a key', created_at: CHANGE_NOW - 9e6, author: null, session: { private: true } }],
  });
  // The failed check is said, the passed one is behind its count.
  expect(all('change-check')).toHaveLength(1);
  expect(words(one('change-checks-heading'))).toBe('Checks1 failed · 1 of 2 passed');
  expect(words(one('change-checks-passed'))).toBe('1 passed');
  await press('change-checks-passed');
  expect(all('change-check')).toHaveLength(2);
  await press('change-checks-passed');
  expect(all('change-check')).toHaveLength(1);
  expect(words(one('change-findings-heading'))).toBe('Findings1 open');
  expect(words(one('change-attempts-heading'))).toBe('Other attempts2');
  // The attempt that speaks leads, then what stands in the way, then what was tried before.
  const order = all(/^change-(attempt|checks|findings|attempts)$/).map((n) => n.props.testID);
  expect(order).toEqual(['change-attempt', 'change-checks', 'change-findings', 'change-attempts']);
  expect(words(one('change-attempt'))).toContain('Latest attempt');
  // The open finding first, with its place.
  expect(all(/^change-finding-/).map((n) => n.props.testID)).toEqual(['change-finding-open', 'change-finding-over']);
  expect(words(one('change-finding-open'))).toContain('src/stop.ts:4');
  expect(has('change-private-run-ended')).toBe(true);
  await press('change-attempt-r1');
  await press('change-attempt');
  expect(pushed).toEqual(['/run/r1', '/run/r2']);
  expect(words()).toContain('Reads well now');
  expect(words()).not.toContain('Waiting on a key');
  await press('change-stage-press-work');
  expect(words(one('change-note-blocker'))).toContain('Private session');
});

test('a target that went back says which version it runs', async () => {
  await page({ ...landed, reach: reach('rolled_back', { now: deploy(2, 'live', BASE) }) });
  expect([now(), isOpen()]).toEqual(['Rolled back <orange>', ['live']]);
  expect(words(one('change-live-web'))).toContain('back onbbbbbbb');
  await press('change-live-web');
  expect(pushed).toEqual(['/deploy/dp-2']);
});

test('an attempt that landed and waits on its deploy is not still landing', async () => {
  await page(pressed);
  await press('change-stage-press-land');
  expect(words(one('change-attempt'))).not.toContain('landing');
});

// ── the code ─────────────────────────────────────────────────────────────────

test("a pull request's files with their totals", async () => {
  set({ pullRequestDetails: { [PR]: { _id: PR, files: [file('src/stop.ts'), file('src/words.ts', { patch: undefined })] } } });
  await page({ pr_number: 12, pr: pull() });
  expect(words(one('change-code-totals'))).toContain('2 files');
  expect(words(one('change-code-totals'))).toContain('+4');
  expect(words(one('change-code-files'))).toContain('src/words.ts');
});

test("the author's guide walks through the code before its files, but not for a pass", async () => {
  const task_id = fixtureId('tskone');
  const guide = { taskEvidence: { [task_id]: { _id: task_id, change_guide: { summary: 'Read the parser first', steps: [{ title: 'Say why', why: 'A stop said nothing', file: 'src/stop.ts', start: 4, end: 9, hunk: '@@ -1 +1 @@\n-a\n+b' }], written_at: 1 } } }, pullRequestDetails: { [PR]: { _id: PR, files: [file('src/stop.ts')] } } };
  set(guide);
  await page({ task_id, pr_number: 12, pr: pull() });
  // The range never breaks at its dash.
  expect(words(one('change-guide'))).toContain('src/stop.ts:4\u2060-\u20609');
  await reset();
  set(guide);
  await page({ task_id, checkout_key: 'dev:/w/app', writers: [writer()], pr_number: 12, pr: pull() });
  expect(has('change-guide')).toBe(false);
});

test('code the reader may not see says so, with its commits as links', async () => {
  answers['repos:canBrowse'] = false;
  await page({ ...landed, reach: reach('live') });
  expect(words(one('change-code-unknown'))).toContain("You can't read this");
  expect(has('change-code-retry')).toBe(false);
  await press('change-code-commit');
  expect(pushed).toEqual([`/commit/acme/app/${SHA}`]);
});

test('code that was read and holds no file is not code that failed to load', async () => {
  set({ pullRequestDetails: { [PR]: { _id: PR, files: [] } } });
  answers['pull_requests:webGet'] = { _id: PR, files: [] };
  await page({ pr_number: 12, pr: pull() });
  expect(words(one('change-code-unknown'))).toContain('No files');
  expect(has('change-code-retry')).toBe(false);
});

test('code whose read failed offers another try, which reads it', async () => {
  await page({ pr_number: 12, pr: pull() });
  expect(words(one('change-code-unknown'))).toContain("Didn't load");
  set({ pullRequestDetails: { [PR]: { _id: PR, files: [file('src/stop.ts')] } } });
  await press('change-code-retry');
  expect(words(one('change-code-files'))).toContain('src/stop.ts');
});

test('a pass landed as one commit lists only the files its visible sessions wrote', async () => {
  set({ commits: { [SHA]: { _id: SHA, sha: SHA, files: [file('src/stop.ts'), file('src/secret.ts')] } } });
  await page({ ...landed, landed_base_sha: undefined, checkout_key: 'dev:/w/app', reach: reach('live'), writers: [writer({ commit_subject: 'Say why it stopped' }), { private: true }] });
  expect(words(one('change-code-commits'))).toContain('src/stop.ts');
  expect(words()).not.toContain('secret');
  expect(words(one('change-code-unseen'))).toBe('Private session');
});

test('a pass draws its parts, and a session the reader may not see has no files and no count', async () => {
  set({ pullRequestDetails: { [PR]: { _id: PR, files: [file('src/stop.ts'), file('src/secret.ts')] } } });
  await page({ checkout_key: 'dev:/w/app', pr_number: 12, pr: pull(), summary: 'One of several', writers: [writer({ commit_subject: 'Say why it stopped' }), { private: true }] });
  expect(words(one('change-part'))).toContain('Say why it stopped');
  expect(words(one('change-part-private'))).toBe('Private session');
  expect(words()).not.toContain('One of several');
  expect(words()).not.toContain('secret');
  expect(has('change-code-totals')).toBe(false);
  await press('change-part-files');
  expect(words(one('change-part'))).toContain('src/stop.ts');
});

// ── what a person does to it ─────────────────────────────────────────────────

test('the title and the summary are edited where they stand; the same words send nothing', async () => {
  spy('updateCodeChange');
  await page();
  const edit = async (text: string, then: string) => { await press('change-title'); await typeIn('change-title-edit-input', text); await press(`change-title-edit-${then}`); };
  await edit('Something else', 'cancel');
  await edit('Say why it stopped', 'save');
  expect(acted).toEqual([]);
  await press('change-title');
  await typeIn('change-title-edit-input', '  ');
  expect(one('change-title-edit-save')!.props.disabled).toBe(true);
  await typeIn('change-title-edit-input', 'Say why, plainly');
  await press('change-title-edit-save');
  await press('change-summary-open');
  await typeIn('change-summary-edit-input', 'It names the cause.');
  await press('change-summary-edit-save');
  expect(acted).toEqual([['updateCodeChange', 'chg-1', { title: 'Say why, plainly' }], ['updateCodeChange', 'chg-1', { summary: 'It names the cause.' }]]);
});

test('the task it is for opens, and a press names another: found by its words, one by its id, or none', async () => {
  spy('linkCodeChangeTask');
  const task = { _id: fixtureId('tskone'), short_id: 'ct-7', title: 'Stops say why', status: 'in_progress' };
  const other = { _id: fixtureId('tsktwo'), short_id: 'ct-8', title: 'Other work', status: 'open', workspace: WS, updated_at: 2 };
  const older = { ...other, _id: fixtureId('tskthree'), short_id: 'ct-11', title: 'Parse the log', updated_at: 1 };
  set({ tasks: { [other._id]: other, [older._id]: older, x: { ...other, _id: 'x', short_id: 'ct-9', title: 'Elsewhere', workspace: 'team:other' }, y: { ...other, _id: 'y', short_id: 'ct-10', title: 'Finished work', status: 'done' } } });
  await page({ task_id: task._id, task });
  expect(words(one('change-task-open'))).toBe('ct-7  Stops say why');
  await press('change-task-open');
  expect(pushed).toEqual(['/task/ct-7']);
  const listed = () => all(/^task-picker-(?!input|list)/).map((n) => String(n.props.testID).slice(12));
  await press('change-task-edit');
  expect(listed()).toEqual(['none', 'ct-8', 'ct-11']);
  // A finished one is found when it is asked for, and another workspace's never is.
  await typeIn('task-picker-input', 'work');
  expect(listed()).toEqual(['ct-8', 'ct-10']);
  await typeIn('task-picker-input', 'elsewhere');
  expect(listed()).toEqual(['empty']);
  await typeIn('task-picker-input', 'parse');
  await press('task-picker-ct-11');
  expect(has('sheet')).toBe(false);
  await press('change-task-edit');
  await press('task-picker-none');
  await press('change-task-edit');
  await typeIn('task-picker-input', ' CT-12 ');
  await press('task-picker-typed');
  expect(acted).toEqual([['linkCodeChangeTask', 'chg-1', older._id], ['linkCodeChangeTask', 'chg-1', null], ['linkCodeChangeTask', 'chg-1', 'ct-12']]);
});

test("a task linked a moment ago is named from the store while the change's own word for it is on its way", async () => {
  const id = fixtureId('tskone');
  const row = changeRow(1, { workspace: WS, task_id: id });
  set({ codeChanges: { [row._id]: row }, tasks: { [id]: { _id: id, short_id: 'ct-7', title: 'Stops say why', status: 'open', workspace: WS } } });
  reading.add('codeChanges:get');
  await open();
  expect(words(one('change-task'))).toContain('ct-7  Stops say why');
});

test('a task the reader may not see is said to exist and opens nothing', async () => {
  await page({ task_id: fixtureId('tskone'), task: { private: true } });
  expect(words(one('change-task'))).toBe('a private task');
  expect(has('change-task-open')).toBe(false);
});

test('the reply goes to the session shipping it, names the change, and says it went', async () => {
  await page({ writer: session });
  expect(one('change-reply-input')!.props.accessibilityLabel).toBe('Message Fix the stop');
  expect(one('change-reply-send')!.props.disabled).toBe(true);
  await typeIn('change-reply-input', 'Hold this one');
  await press('change-reply-send');
  expect(sent).toEqual([[SES, '@[Say why it stopped chg-1]\n\nHold this one', undefined, 'Hold this one']]);
  expect(one('change-reply-input')!.props.value).toBe('');
  await press('change-reply-sent');
  expect(pushed).toEqual([`/session/${SES}`]);
});

test('the reply bar gives its room to another field being written in, and keeps its own', async () => {
  await page({ writer: session });
  await typeIn('change-reply-input', 'Hold this one');
  await press('change-title');
  await keyboardMoves(true);
  expect(has('change-reply')).toBe(false);
  await keyboardMoves(false);
  expect(one('change-reply-input')!.props.value).toBe('Hold this one');
  await during(() => one('change-reply-input')!.props.onFocus());
  await keyboardMoves(true);
  expect(has('change-reply')).toBe(true);
  await keyboardMoves(false);
});

test('with no session the reader may see, there is no reply box', async () => {
  await page({ writer: { private: true } });
  expect(has('change-reply')).toBe(false);
});

const drop = async (over: Detail) => { spy('dropCodeChange', { pull_request: over!.pr ? { repository: 'acme/app', number: 12 } : null }); spy('stopLineRun', { ok: true }); await page(over); await openMenu(); await choose('Drop'); };

test('Drop is never one press: it asks about the pull request, says what goes and that it is final, then closes both', async () => {
  await drop({ branch: 'say-why', pr_number: 12, pr: pull(), runs: [checkingRun('r1')] });
  expect(acted).toEqual([]);
  await choose('Close #12');
  const said = popups.at(-1) as any;
  for (const w of ['Drop chg-1', 'the run going now', 'acme/app#12', 'Its branch and commits', 'Cannot be undone', 'say-why']) expect(`${said.title}\n${said.message}`).toContain(w);
  expect(acted).toEqual([]);
  await choose('Drop chg-1');
  expect(acted).toEqual([['dropCodeChange', 'chg-1']]);
  expect(actions).toEqual([{ name: 'prCli:close', args: { repository: 'acme/app', number: 12 } }]);
});

test('leaving the pull request open drops the change all the same, with why, and closes nothing', async () => {
  await drop({ pr_number: 12, pr: pull(), runs: [checkingRun('r1')] });
  await choose('Leave #12 open');
  expect((popups.at(-1) as any).message).toContain('acme/app#12, still open');
  await during(() => (popups.at(-1) as any).onSubmit('Sarah takes it from here'));
  expect(acted).toEqual([['dropCodeChange', 'chg-1', 'Sarah takes it from here']]);
  expect(actions).toEqual([]);
});

test('a Drop the server refuses says why, and leaves the pull request alone', async () => {
  await page({ pr_number: 12, pr: pull() });
  set({ dropCodeChange: async () => { throw new Error('chg-1 is going onto main now; try again in a minute'); } });
  await openMenu();
  await choose('Drop');
  await choose('Close #12');
  await choose('Drop chg-1');
  expect((popups.at(-1) as any).message).toContain('chg-1 is going onto main now; try again in a minute');
  expect(actions).toEqual([]);
});

test('a pull request GitHub would not close is said to be open still', async () => {
  actionAnswer.value = { error: 'No access to acme/app' };
  await drop({ pr_number: 12, pr: pull() });
  await choose('Close #12');
  await choose('Drop chg-1');
  expect((popups.at(-1) as any).message).toContain('#12 is still open: No access to acme/app');
});

test('a change with no pull request drops after one review', async () => {
  await drop({});
  // The review asks why, and takes no answer for one.
  expect(popups.at(-1)!).toMatchObject({ kind: 'prompt', optional: true });
  await choose('Drop chg-1');
  expect(acted).toEqual([['dropCodeChange', 'chg-1']]);
});

// ── the public link ──────────────────────────────────────────────────────────

const TOKEN = '1a221088-1fc3-48c8-a814-71119676adf0';
const native = globalThis as { expo?: unknown };

test('a public link is turned on after its review, with a token from the system, and shared', async () => {
  native.expo = { uuidv4: () => TOKEN };
  spy('shareCodeChange');
  // A title worked out from a file name is not what the link shows.
  await page({ title: 'Edits to stop.ts', title_source: 'files', summary: 'It names the cause.', summary_source: 'writer' });
  expect(await openMenu()).toContain('Public link');
  await choose('Public link');
  const said = popups.at(-1) as any;
  expect(acted).toEqual([]);
  expect(said.message).toContain('A code change');
  expect(said.message).toContain('It names the cause.');
  expect(said.message).not.toContain('stop.ts');
  await choose('Turn on');
  expect(acted).toEqual([['shareCodeChange', 'chg-1', TOKEN]]);
  expect(shares).toEqual([`https://codecast.sh/share/change/${TOKEN}`]);
  delete native.expo;
});

test('a phone with no secure randomness offers no link', async () => {
  delete native.expo;
  spy('shareCodeChange');
  await page();
  expect(await openMenu()).not.toContain('Public link');
});

test('a link that is on is shared again, and turned off in one press', async () => {
  spy('shareCodeChange');
  await page({ share_token: TOKEN });
  await openMenu();
  await choose('Share the public link');
  expect(shares).toEqual([`https://codecast.sh/share/change/${TOKEN}`]);
  await choose('Turn off the public link');
  expect(acted).toEqual([['shareCodeChange', 'chg-1', null]]);
});

const shared = { short_id: 'chg-1', title: 'Say why it stopped', summary: 'It names the cause.', created_at: CHANGE_NOW - 9e6, started_at: CHANGE_NOW - 8e6, landed_at: CHANGE_NOW, closed_at: null, reverted_at: null, stages: STAGES.map((id) => ({ id, label: id[0]!.toUpperCase() + id.slice(1), state: id === 'live' ? 'active' : 'done' })), now: { stage: 'live', state: 'done', word: 'live', tone: 'green', since: null } };

test('a public link opened by someone who may not read the change shows what the link shows', async () => {
  answers['codeChanges:get'] = null;
  answers['codeChanges:getShared'] = shared;
  await open('chg-1', { share: TOKEN });
  expect(words(one('shared-change'))).toContain('Say why it stopped');
  expect(words(one('shared-change-now'))).toBe('Live');
  expect(words(one('shared-change-summary'))).toBe('It names the cause.');
  expect(words(one('shared-stage-land'))).toContain('Landed');
  expect(words(one('change-kind'))).toBe('Change');
  // What it shares on is the link it came by: the change's own address would open for nobody new.
  expect(await openMenu()).toEqual(['Copy link', 'Share…']);
  await choose('Share…');
  expect(shares).toEqual([`https://codecast.sh/share/change/${TOKEN}`]);
  expect(all(/^change-/).map((n) => n.props.testID)).toEqual(['change-kind']);
});

test('the same link opened by someone who may read it is the change itself', async () => {
  answers['codeChanges:getShared'] = shared;
  answers['codeChanges:get'] = changeAnswer(1, { workspace: WS });
  await open('chg-1', { share: TOKEN });
  expect(has('shared-change')).toBe(false);
  expect(has('change-screen-chg-1')).toBe(true);
});

test('a link that was turned off is a change nobody here may see', async () => {
  answers['codeChanges:get'] = null;
  answers['codeChanges:getShared'] = null;
  await open('chg-1', { share: TOKEN });
  expect(words(one('change-refused'))).toContain('No change chg-1 you can see');
  // Given a view, iOS draws a button even round an empty one.
  expect(one('header')!.props.right).toBe(false);
});

// ── no change to draw ────────────────────────────────────────────────────────

test('a change that is not there and one the reader may not see are the same screen, with the list to go to', async () => {
  answers['codeChanges:get'] = null;
  await open();
  expect(words(one('change-refused'))).toContain('No change chg-1 you can see');
  await press('change-kind');
  await press('change-refused-act');
  expect(pushed).toEqual(['/changes', 'replace /changes']);
});

test('a cold load says nothing it does not know', async () => {
  reading.add('codeChanges:get');
  await open();
  expect(has('change-loading')).toBe(true);
  expect(words()).toBe('Change');
});

test('a change the list already holds paints before its own read answers, with nothing yet to drop or share', async () => {
  const row = changeRow(1, { workspace: WS, title: 'Say why it stopped' });
  set({ codeChanges: { [row._id]: row } });
  reading.add('codeChanges:get');
  await open();
  expect(words(one('change-title'))).toBe('Say why it stopped');
  expect(has('change-reading')).toBe(true);
  const menu = await openMenu();
  expect(menu).not.toContain('Drop');
  expect(menu).not.toContain('Public link');
});

test('a server without these functions: the held record stays, the rest is said to be missing, and Try again reads anew', async () => {
  const row = changeRow(1, { workspace: WS, title: 'Say why it stopped' });
  set({ codeChanges: { [row._id]: row } });
  await open();
  expect(words(one('change-title'))).toBe('Say why it stopped');
  expect(words(one('change-rest-unread'))).toContain("The rest of this change didn't load");
  expect(has('change-stages')).toBe(false);
  answers['codeChanges:get'] = changeAnswer(1, { workspace: WS, title: 'Say why it stopped' });
  await press('change-rest-retry');
  expect([has('change-rest-unread'), has('change-stages')]).toEqual([false, true]);
  await reset();
  await open();
  expect(words(one('change-error'))).toContain("This change didn't load");
  answers['codeChanges:get'] = changeAnswer(1, { workspace: WS, title: 'Say why it stopped' });
  await press('change-error-act');
  expect(words(one('change-title'))).toBe('Say why it stopped');
  expect(useInboxStore.getState().codeChanges).toBeDefined();
});
