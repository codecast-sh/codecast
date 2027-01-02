import { describe, expect, test } from 'bun:test';
import type { BucketItem, InboxSession } from '@codecast/web/store/inboxStore';
import type { TriggerRow } from '@codecast/web/components/triggerTasks';
import { lensGroups } from './inboxLensGroups';
import { boltAccent, cardBarLines, cardTriggerRows, dockDot } from './cardBars';

const NOW = 1_700_000_000_000;
const id = (tag: string) => tag.padEnd(32, '0');
const row = (tag: string, extra: Record<string, unknown> = {}): InboxSession => ({
  _id: id(tag), session_id: `s-${tag}`, user_id: 'me', agent_type: 'claude_code', title: tag, message_count: 4,
  started_at: NOW - 3_600_000, updated_at: NOW - 60_000, is_idle: true, has_pending: false, ...extra,
}) as InboxSession;

// Activity order (the pool's order) is a, b, c; creation order is c, a, b.
const a = row('a', { git_root: '/src/billing', owner_device_id: 'mbp', started_at: NOW - 2_000, updated_at: NOW - 100 });
const b = row('b', { git_root: '/src/billing', owner_device_id: 'mbp', started_at: NOW - 3_000, updated_at: NOW - 200 });
const c = row('c', { git_root: '/src/billing', owner_device_id: 'linux', started_at: NOW - 1_000, updated_at: NOW - 300 });
const pinned = row('p', { git_root: '/src/billing', owner_device_id: 'mbp', is_pinned: true, started_at: NOW - 9_000, updated_at: NOW - 9_000 });
const LAUNCH = id('lbllaunch');
const buckets = { [LAUNCH]: { _id: LAUNCH, name: 'launch', sort_order: 1 } as BucketItem };
const recent = { sort: 'recent' as const, oldestFirst: false };
const created = { sort: 'created' as const, oldestFirst: false };
const ids = (rows: InboxSession[]) => rows.map((r) => r._id[0]);

describe('lensGroups', () => {
  test('label groups then folder groups, each in the chosen sort with pins leading', () => {
    const input = { mode: 'bucket' as const, rows: [a, b, c, pinned], buckets, bucketByConv: { [a._id]: LAUNCH, [c._id]: LAUNCH } };
    const byRecent = lensGroups({ ...input, arrange: recent })!;
    expect(byRecent.map((g) => g.key)).toEqual([`bucket_${LAUNCH}`, 'bucketproj_billing']);
    expect(ids(byRecent[0].items)).toEqual(['a', 'c']);
    const byCreated = lensGroups({ ...input, arrange: created })!;
    expect(ids(byCreated[0].items)).toEqual(['c', 'a']);
    expect(ids(byCreated[1].items)).toEqual(['p', 'b']);
  });

  test('machine groups only for named machines, the rest by folder', () => {
    const groups = lensGroups({ mode: 'machine', rows: [a, b, c], arrange: recent, namedMachine: (d) => d === 'mbp', machineName: () => 'Laptop' })!;
    expect(groups.map((g) => [g.key, g.label, ids(g.items)])).toEqual([['machine_mbp', 'Laptop', ['a', 'b']], ['machineproj_billing', 'billing', ['c']]]);
  });

  test('trigger groups hold the sessions a trigger drives; a trigger with none has no group', () => {
    const trig = (tid: string, home?: string) => ({ task: { _id: tid, title: `t ${tid}`, status: 'scheduled', originating_conversation_id: home } }) as unknown as TriggerRow;
    const groups = lensGroups({ mode: 'trigger', rows: [a, b, c], arrange: recent, triggerRows: [trig('t1', b._id), trig('t2')] })!;
    expect(groups.map((g) => [g.key, ids(g.items)])).toEqual([['trigger_t1', ['b']], ['triggerproj_billing', ['a', 'c']]]);
  });

  describe('project lens, sessions with no project', () => {
    const filed = row('f', { git_root: '/src/billing', project_id: 'pj1', started_at: NOW - 5_000, updated_at: NOW - 50 });
    const rows = [filed, a, b, c];
    const org = { tasks: {}, plans: {}, initiatives: {}, roles: [], people: [], meId: null, projects: { pj1: { _id: 'pj1', title: 'Billing app' } }, sessions: Object.fromEntries(rows.map((r) => [r._id, r])) } as never;
    const input = { mode: 'project' as const, rows, arrange: recent, org };

    test('by folder is the default: the folder tier follows the projects', () => {
      const groups = lensGroups(input)!;
      expect(groups.map((g) => [g.key, g.tone, ids(g.items)])).toEqual([['project_project:pj1', 'lens', ['f']], ['projectproj_billing', 'label', ['a', 'b', 'c']]]);
      expect(lensGroups({ ...input, noProject: 'folder' })).toEqual(groups);
    });

    test('together makes one other group, muted, ordered among the projects and in the chosen sort', () => {
      const groups = lensGroups({ ...input, noProject: 'together' })!;
      expect(groups.map((g) => [g.key, g.label, g.tone, ids(g.items)])).toEqual([['project_other', 'other', 'other', ['a', 'b', 'c']], ['project_project:pj1', 'Billing app', 'lens', ['f']]]);
      expect(ids(lensGroups({ ...input, noProject: 'together', arrange: created })![0].items)).toEqual(['c', 'a', 'b']);
    });

    test('the pref is the Project view only', () => {
      expect(lensGroups({ ...input, mode: 'goal', noProject: 'together' })!.map((g) => g.key)).toEqual(lensGroups({ ...input, mode: 'goal' })!.map((g) => g.key));
    });
  });

  test('not a lens: null', () => {
    expect(lensGroups({ mode: 'grouped', rows: [a], arrange: recent })).toBeNull();
    expect(lensGroups({ mode: 'recent', rows: [a], arrange: recent })).toBeNull();
  });
});

describe('cardBars', () => {
  const trig = (tid: string, status: string, run_at: number, home: string) => ({ task: { _id: tid, title: tid, status, run_at, originating_conversation_id: home } }) as unknown as TriggerRow;
  const rows = [trig('nightly', 'scheduled', 5, a._id), trig('hourly', 'scheduled', 2, a._id), trig('other', 'scheduled', 1, b._id)];
  test('a card carries the triggers that fire into it', () => {
    expect(cardTriggerRows(rows, a).map((r) => r.task._id)).toEqual(['nightly', 'hourly']);
  });
  test('strip speaks for the next to fire; full lists each; hidden none', () => {
    const mine = cardTriggerRows(rows, a);
    expect(cardBarLines(mine, 'strip').map(({ tasks, ...line }) => line)).toEqual([{ key: 'strip', title: '2 triggers · nightly · hourly', accent: 'normal' }]);
    expect(cardBarLines(mine, 'full').map((l) => l.title)).toEqual(['nightly', 'hourly']);
    expect(cardBarLines(mine, 'hidden')).toEqual([]);
  });
  test('the bolt wears the running accent while a run goes, before a failed last run, and the red is back when it ends', () => {
    expect(boltAccent('attention', true)).toBe('running');
    expect(boltAccent('paused', true)).toBe('running');
    expect(boltAccent('attention', false)).toBe('attention');
    expect(boltAccent('paused', false)).toBe('paused');
  });
  test('a dock row wears one dot: green while a run goes, red after a failed run', () => {
    expect(dockDot({ status: 'running', last_run_failed: true }, false)).toBe('running');
    expect(dockDot({ status: 'paused', last_run_failed: true }, true)).toBe('running');
    expect(dockDot({ status: 'paused', last_run_failed: true }, false)).toBe('failed');
    expect(dockDot({ status: 'scheduled', last_run_failed: true }, false)).toBe('failed');
    expect(dockDot({ status: 'paused' }, false)).toBeNull();
  });
  test('a line names the triggers it stands for, so the bar can ask which of them have a run going', () => {
    const mine = cardTriggerRows(rows, a);
    expect(cardBarLines(mine, 'strip')[0]!.tasks.map((t) => t._id)).toEqual(['nightly', 'hourly']);
    expect(cardBarLines(mine, 'full').map((l) => l.tasks.map((t) => t._id))).toEqual([['nightly'], ['hourly']]);
  });
});
