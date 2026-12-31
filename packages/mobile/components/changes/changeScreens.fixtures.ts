// Rows as codeChanges.get sends them, for the change screens' mount tests (components/changes/*.mount.test.tsx).
import { CHANGE_NOW, checkingRun } from '../../../web/test-helpers/codeChanges';
import { TEAM_ID, VIEWER_ID, fixtureId } from './changeScreens.testkit';

export const WS = `team:${TEAM_ID}`;
export const SHA = 'ddddddd4444eeee5555ffff6666aaaa7777bbbb0';
export const BASE = 'bbbbbbb1111cccc2222dddd3333eeee4444ffff0';
export const SES = fixtureId('sesone');
export const DEC = fixtureId('decone');
export const PR = fixtureId('prone');

export const writer = (over: Record<string, unknown> = {}) => ({ conversation_id: SES, short_id: 'jx7abcd', title: 'Fix the stop', state: 'working' as const, paths: ['src/stop.ts'], path_count: 1, created_at: CHANGE_NOW, ...over });
export const session = { conversation_id: SES, short_id: 'jx7abcd', title: 'Fix the stop' };
export const at = (node: string, over: Record<string, unknown> = {}) => checkingRun('r1', { user_id: VIEWER_ID, current_node_id: node, node_statuses: [{ node_id: 'ci', status: 'completed', started_at: CHANGE_NOW - 9e5, completed_at: CHANGE_NOW - 8e5 }, { node_id: node, status: 'running', started_at: CHANGE_NOW - 6e5 }], ...over } as any);
export const ended = (reason: string, over: Record<string, unknown> = {}) => at('ci', { status: 'failed', fail_reason: reason, node_statuses: [{ node_id: 'ci', status: 'failed', started_at: CHANGE_NOW - 9e5, completed_at: CHANGE_NOW - 8e5 }], ...over });
export const pull = (over: Record<string, unknown> = {}) => ({ _id: PR, repository: 'acme/app', number: 12, title: 'Say why', state: 'open' as const, head_ref: 'say-why', base_ref: 'main', head_sha: SHA, created_at: CHANGE_NOW, updated_at: CHANGE_NOW, ...over });
export const landed = { landed_at: CHANGE_NOW, landed_sha: SHA, landed_base_sha: BASE, landed_shas: [SHA], commits: [{ sha: SHA, subject: 'Say why it stopped', at: CHANGE_NOW }], reach_read: 'read' as const };
export const deploy = (n: number, status: string, sha = SHA) => ({ short_id: `dp-${n}`, status, sha, at: CHANGE_NOW, url: null }) as any;
export const reach = (state: string, over: Record<string, unknown> = {}) => ({ state, sha: SHA, targets: [{ target: 'web', state, deploy: state === 'waiting' ? null : deploy(1, state === 'live' ? 'live' : 'running'), now: null, ...over }] }) as any;
export const file = (filename: string, over: Record<string, unknown> = {}) => ({ filename, status: 'modified', additions: 2, deletions: 1, changes: 3, patch: '@@ -1,2 +1,3 @@\n a\n-b\n+c\n+d', ...over });

export const card = (over: Record<string, unknown> = {}) => ({ _id: DEC, short_id: 'sd-9', conversation_id: SES, session_id: 's1', question: 'Ship the new stop reasons?', options: [{ label: 'Ship' }, { label: 'No' }], blocking: true, status: 'pending', created_at: CHANGE_NOW, asked_user_ids: [VIEWER_ID], ...over });
export const gate = { status: 'paused', gate_node_id: 'gate', gate_decision_id: DEC, gate_decision_status: 'pending' };
/** A landed change whose run waits for a person to press its deploy, and the target it waits on. */
export const pressed = { ...landed, reach: reach('waiting'), runs: [at('deploy__wait', { node_statuses: [{ node_id: 'land', status: 'completed', started_at: CHANGE_NOW - 9e5, completed_at: CHANGE_NOW - 8e5 }, { node_id: 'deploy__wait', status: 'running', started_at: CHANGE_NOW - 6e5, result_preview: 'waiting for a press' }] })] };
export const target = (over: Record<string, unknown> = {}, queue: Record<string, unknown> = {}) => ({ _id: 'tg1', name: 'web', repository: 'acme/app', workspace: WS, runs: 'here', can_deploy: true, ...over, queue: { head_sha: SHA, head_ci: 'passed', known: true, groups: [], commits: 1, shown: 1, untouched: 0, ...queue } });
