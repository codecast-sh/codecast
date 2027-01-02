// What a person does from a change's head (docs/architecture/changes.md CH2): answer what its session asked, merge or
// review its pull request, send its deploy, open what reddened main, and what its ⋯ puts on a public link. Every press
// with a consequence is reviewed first, and a press nobody can make says why.
// Run: cd packages/mobile && bun test --isolate components/changes/changeActs.mount.test.tsx
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { CHANGE_NOW, changeAnswer, changeRow } from '../../../web/test-helpers/codeChanges';
import { DEC, PR, SES, SHA, WS, at, card, ended, pressed, pull, session, target } from './changeScreens.fixtures';
import { VIEWER_ID, acted, actionAnswer, actions, answers, choose, during, has, one, params, popups, press, pushed, reset, set, show, spy, useInboxStore, words } from './changeScreens.testkit';

// GitHub's own log of a branch, which needs a signed-in browse of the repository.
const browse = { ...(await import('@codecast/web/hooks/useRepoBrowse')) };
let newest: string[] = [];
mock.module('@codecast/web/hooks/useRepoBrowse', () => ({ ...browse, useRepoLog: (repository?: string) => ({ commits: repository ? newest.map((sha) => ({ sha })) : [], ready: true }) }));
// What the server says of a Ship press; null presses as it does with nothing to refuse.
let refusal: string | null = null;
const approval = { ...(await import('@codecast/web/hooks/usePressApproval')) };
mock.module('@codecast/web/hooks/usePressApproval', () => ({ ...approval, usePressApproval: () => ({ files: null, record: async () => ({ recorded: false, refused: refusal }) }) }));
const { default: ChangeScreen } = await import('../../app/change/[id]');
type Detail = Parameters<typeof changeAnswer>[1];

beforeEach(async () => { refusal = null; await reset(); });
afterAll(reset);

const page = (over: Detail = {}) => { answers['codeChanges:get'] = changeAnswer(1, { workspace: WS, title: 'Say why it stopped', ...over }); params.value = { id: 'chg-1' }; return show(<ChangeScreen />); };
const popup = () => popups.at(-1) as any;
const said = () => `${popup().title}\n${popup().message}`;
const labels = () => popup().items.map((i: any) => i.label) as string[];
const calls = (name: string) => actions.filter((a) => a.name === name).map((a) => a.args);

// ── what its session asked ───────────────────────────────────────────────────

const run = at('fix', { workflow_name: 'change', waiting_on_session: { node_id: 'ci', conversation_id: SES, since: CHANGE_NOW, blocked: true } });
const asking = { runs: [run], writer: session };

test("a card the shipping session asked with leads the screen, though the change's own record names none", async () => {
  set({ sessionDecisions: { [DEC]: card() }, workflowRuns: { r1: { ...run, workspace: WS } } });
  await page(asking);
  expect(one('decision-card')!.props).toMatchObject({ decisionRef: DEC, question: 'Ship the new stop reasons?' });
  expect(has(/^change-act-/)).toBe(false);
});

test('asked in words with no card, the way to answer is the session', async () => {
  set({ workflowRuns: { r1: { ...run, workspace: WS } } });
  await page(asking);
  expect(words(one('change-now'))).toBe('Asks a person');
  expect(has('decision-card')).toBe(false);
  await press('change-act-session');
  expect(pushed).toEqual([`/session/${SES}`]);
});

// ── its pull request ─────────────────────────────────────────────────────────

const green = [{ name: 'ci', status: 'completed', conclusion: 'success' }];
const ready = (over = {}) => ({ pr_number: 12, pr: pull({ review_decision: 'APPROVED', checks: green, checks_state: 'success', additions: 9, deletions: 2, changed_files: 3, ...over }) });
const unreviewed = (over = {}) => ({ pr_number: 12, pr: pull({ review_decision: 'REVIEW_REQUIRED', checks: green, author_github_username: 'someone', ...over }) });

test('ready to land, it is merged from here after its review, once, pinned to the head that was read', async () => {
  await page(ready());
  await press('pull-merge');
  for (const w of ['Merge #12', '3 files', 'Merges into main', 'Squash and merge', 'refused if it moves']) expect(said()).toContain(w);
  expect(actions).toEqual([]);
  await choose('Merge into main');
  expect(calls('prCli:merge')).toEqual([{ repository: 'acme/app', number: 12, expected_head_sha: SHA, method: 'squash', delete_branch: true }]);
  expect([words(one('pull-merge')), one('pull-merge')!.props.disabled, has('pull-merge-options')]).toEqual(['Merged', true, false]);
});

test('how it goes in is chosen beside it, and kept', async () => {
  await page(ready());
  await press('pull-merge-options');
  expect(labels()).toEqual(['Squash and merge', 'Merge commit', 'Rebase and merge', 'Delete the branch after merging', 'Auto-merge when checks pass']);
  await choose('Rebase and merge');
  await press('pull-merge-options');
  await choose('Delete the branch after merging');
  expect((useInboxStore.getState().clientState.ui as any)).toMatchObject({ pr_merge_method: 'rebase', pr_delete_branch: false });
  await press('pull-merge-options');
  await choose('Auto-merge when checks pass');
  expect(actions).toEqual([]);
  await choose('Turn on auto-merge');
  expect(calls('prCli:autoMerge')).toEqual([{ repository: 'acme/app', number: 12, expected_head_sha: SHA, enabled: true, method: 'rebase' }]);
  expect(words(one('pull-merge-says'))).toBe('Auto-merge is on');
});

test("GitHub's refusal is said, and Merge can be pressed again", async () => {
  actionAnswer.by['prCli:merge'] = { error: 'Head branch was modified' };
  await page(ready());
  await press('pull-merge');
  await choose('Merge into main');
  expect(said()).toBe('#12 is not merged\nHead branch was modified');
  expect(one('pull-merge')!.props.disabled).toBe(false);
});

test('held by protection it says so and offers the pull request; an account GitHub lets past it is offered that, reviewed as such', async () => {
  actionAnswer.by['prCli:mergeAccess'] = { held: true, can_bypass: true, merge_state: 'BLOCKED', as: 'viewer' };
  await page(ready({ mergeable_state: 'blocked' }));
  expect(one('pull-merge')!.props.disabled).toBe(true);
  expect(words(one('pull-merge-says'))).toBe('Blocked');
  await press('change-act-pull');
  expect(pushed).toEqual(['/pr/acme/app/12']);
  await press('pull-merge-options');
  await choose('Bypass protection and merge');
  expect(said()).toContain('Skips: Required checks and reviews');
  await choose('Bypass and merge');
  expect(calls('prCli:merge')).toEqual([{ repository: 'acme/app', number: 12, expected_head_sha: SHA, method: 'squash', delete_branch: true, bypass: true }]);
});

test('needing a review, it is approved from here after its own review', async () => {
  await page(unreviewed());
  expect(words(one('change-now'))).toBe('Needs review');
  await press('pull-approve');
  expect(said()).toContain('Approve #12');
  expect(actions).toEqual([]);
  await choose('Approve');
  expect(calls('reviews:submitPending')).toEqual([{ pull_request_id: PR, event: 'APPROVE' }]);
  expect(words(one('pull-review-sent'))).toBe('Approved');
});

test('changes are asked for in words', async () => {
  await page(unreviewed());
  await press('pull-request-changes');
  expect(popup().kind).toBe('prompt');
  await during(() => popup().onSubmit(' Name the cause '));
  expect(calls('reviews:submitPending')).toEqual([{ pull_request_id: PR, event: 'REQUEST_CHANGES', body: 'Name the cause' }]);
});

test("one's own pull request is not one's to approve: it opens", async () => {
  const me = useInboxStore.getState().currentUser;
  set({ currentUser: { ...me, github_username: 'Someone' } });
  await page(unreviewed());
  expect(has('pull-approve')).toBe(false);
  await press('change-act-pull');
  expect(pushed).toEqual(['/pr/acme/app/12']);
  set({ currentUser: me });
});

// ── its deploy, and main ─────────────────────────────────────────────────────

test('a deploy a person must press is in the head, reviewed before it goes', async () => {
  set({ deployTargets: { tg1: target() } });
  await page(pressed);
  expect(words(one('change-now'))).toBe('Deploy held');
  await press('change-deploy-web');
  expect(popup().buttons).toHaveLength(2);
  expect(has('change-act-deploys')).toBe(false);
});

for (const [why, row] of Object.entries({ 'CI failed on main': target({}, { head_ci: 'failed' }), 'Someone else sends it': target({ can_deploy: false }), 'Not sent from Codecast': target({ runs: 'push' }) })) {
  test(`a target that cannot be sent keeps its row, which says why and opens the Deploys screen: ${why}`, async () => {
    set({ deployTargets: { tg1: row } });
    await page(pressed);
    expect(has('change-deploy-web')).toBe(false);
    expect(words(one('change-deploy-why'))).toBe(`web · ${why}`);
    expect(words(one('change-target-web'))).toContain(why);
    await press('change-target-web');
    await press('change-act-deploys');
    expect(pushed).toEqual(['/deploys', '/deploys']);
  });
}

const held = { runs: [at('land__wait_main')] };
test('held while main is red, it opens the commit main failed at', async () => {
  set({ deployTargets: { tg1: target({}, { head_ci: 'failed' }) } });
  await page(held);
  expect(words(one('change-now'))).toContain('Main is red');
  await press('change-act-main');
  expect(pushed).toEqual([`/commit/acme/app/${SHA}`]);
});

test('with no queue that failed, it opens the newest commit on main', async () => {
  newest = [SHA];
  await page(held);
  expect(words(one('change-act-main'))).toBe('Open the newest commit on main');
  await press('change-act-main');
  expect(pushed).toEqual([`/commit/acme/app/${SHA}`]);
});

// ── ship again ───────────────────────────────────────────────────────────────

const stoppedPage = async (over: Detail = {}) => {
  const run = ended('Cancelled by user', { workflow_name: 'change' });
  set({ workflowRuns: { r1: { ...run, workspace: WS } } });
  await page({ runs: [run], writer: session, ...over });
};

test('shipping again asks its session for this change by name, once, and opens the session', async () => {
  spy('sendMessage');
  await stoppedPage();
  await press('change-act-again');
  expect(acted).toHaveLength(1);
  expect(acted[0]!.slice(0, 2)).toEqual(['sendMessage', SES]);
  expect(acted[0]![2]).toContain('--change chg-1 ');
  expect([words(one('change-act-again')), one('change-act-again')!.props.disabled]).toEqual(['Starting…', true]);
  await press('ship-asked-open');
  expect(pushed).toEqual([`/session/${SES}`]);
});

test('a press the server refuses asks nobody, says why, and can be pressed again', async () => {
  spy('sendMessage');
  refusal = 'chg-1 is already shipping';
  await stoppedPage();
  await press('change-act-again');
  expect(acted).toEqual([]);
  expect(words(one('ship-refused'))).toBe('chg-1 is already shipping');
  expect(words(one('change-act-again'))).toBe('Ship again');
});

const pressOn = (change: string) => [
  { _id: 'm1', role: 'user', content: `Run your change through the Ship flow: \`cast flow run change --change ${change} --title "x"\`.`, timestamp: CHANGE_NOW + 1000 },
  { _id: 'm2', role: 'assistant', content: 'Another session is landing this branch.', timestamp: CHANGE_NOW + 2000 },
];
const settled = { [SES]: { _id: SES, inbox_killed_at: CHANGE_NOW + 3000 } };

test('a start its session turned down says so in its words, and opens the reply', async () => {
  set({ sessions: settled, messages: { [SES]: pressOn('chg-1') } });
  await stoppedPage();
  expect(words(one('ship-declined'))).toContain('Another session is landing this branch.');
  await press('ship-declined-open');
  expect(pushed).toEqual([`/session/${SES}?message=m2`]);
});

test('what the session said of another change is not said here', async () => {
  set({ sessions: settled, messages: { [SES]: pressOn('chg-12') } });
  await stoppedPage();
  expect(has('ship-declined')).toBe(false);
});

test('a screen reader hears a button\'s words and never its icon', async () => {
  await stoppedPage();
  const button = one('change-act-again')!;
  expect(button.props.accessibilityLabel).toBe('Ship again');
  const icons = button.findAll((n) => (n.type as unknown) === 'FontAwesome');
  expect(icons.map((n) => [n.props.accessible, n.props.accessibilityElementsHidden, n.props.importantForAccessibility])).toEqual([[false, true, 'no-hide-descendants']]);
});

// ── ⋯ ────────────────────────────────────────────────────────────────────────

test('its menu: copy, share, the public link, and Drop last, every row with a glyph', async () => {
  await page({ share_token: '1a221088-1fc3-48c8-a814-71119676adf0' });
  await press('object-menu');
  expect(labels()).toEqual(['Copy chg-1', 'Copy link', 'Share…', 'Share the public link', 'Turn off the public link', 'Drop']);
  expect(popup().items.every((i: any) => i.icon)).toBe(true);
});

const TOKEN = '1a221088-1fc3-48c8-a814-71119676adf0';
test('a public link whose words have moved on is given the new ones after a review with both in view', async () => {
  spy('shareCodeChange');
  await page({ share_token: TOKEN, title_source: 'person', shared_words: { title: 'Stops', summary: null } });
  await press('object-menu');
  await choose('Update the public link');
  expect(said()).toContain('Shows: Stops');
  expect(said()).toContain('Now reads: Say why it stopped');
  expect(acted).toEqual([]);
  await choose('Show the new words');
  expect(acted).toEqual([['shareCodeChange', 'chg-1', TOKEN]]);
});

test('a link that already shows the change as it reads has nothing to update', async () => {
  await page({ share_token: TOKEN, title_source: 'person', shared_words: { title: 'Say why it stopped', summary: null } });
  await press('object-menu');
  expect(labels()).not.toContain('Update the public link');
});

test('a pull request that could not be asked to close is said to be open still, though the change is dropped', async () => {
  actionAnswer.by['prCli:close'] = new Error('network down');
  spy('dropCodeChange', { pull_request: { repository: 'acme/app', number: 12 } });
  await page({ pr_number: 12, pr: pull() });
  await press('object-menu');
  await choose('Drop');
  await choose('Close #12');
  await choose('Drop chg-1');
  expect(acted).toEqual([['dropCodeChange', 'chg-1']]);
  expect(popup().title).toBe('The pull request is still open');
  expect(popup().message).toContain('#12 is still open: network down');
});

test('how long a now has lasted is beside its word, outside what is announced', async () => {
  await page({ runs: [at('review')], user_id: VIEWER_ID });
  const n = one('change-now')!;
  const clock = words(one('change-now-elapsed'));
  expect(clock.length).toBeGreaterThan(0);
  expect(n.props.accessibilityLiveRegion).toBe('polite');
  expect(`${n.props.accessibilityLabel} ${words(n)}`).not.toContain(clock);
});

test('the head names the branch and its pull request, which opens; one the reader may not see does not', async () => {
  await page({ branch: 'say-why', pr_number: 12, pr: pull() });
  expect(words(one('change-where'))).toBe('Changeacme/app#12say-why');
  await press('change-vehicle-pr');
  expect(pushed).toEqual(['/pr/acme/app/12']);
  await reset();
  await page({ branch: 'say-why', pr_number: 12, pr: { private: true } });
  expect(one('change-vehicle-pr')!.props.onPress).toBeUndefined();
  expect(words(one('change-where'))).toContain('#12');
  expect(has('change-vehicle-pr-private')).toBe(true);
});

test('why it is dropped goes with it when the person says', async () => {
  spy('dropCodeChange', null);
  await page();
  await press('object-menu');
  await choose('Drop');
  await during(() => popup().onSubmit('  One box finds both. '));
  expect(acted).toEqual([['dropCodeChange', 'chg-1', 'One box finds both.']]);
});

test('held from before and not read now, it keeps its record and offers nothing that acts on it', async () => {
  set({ codeChanges: { a: changeRow(1, { workspace: WS, title: 'Say why it stopped', pr_number: 12 }) }, codeChangeDetails: {} });
  answers['codeChanges:get'] = new Error('down');
  params.value = { id: 'chg-1' };
  await show(<ChangeScreen />);
  expect(words(one('change-title'))).toBe('Say why it stopped');
  expect([has('pull-merge'), has('ship-again'), has('decision-card')]).toEqual([false, false, false]);
  await press('object-menu');
  expect(labels()).not.toContain('Drop');
});
