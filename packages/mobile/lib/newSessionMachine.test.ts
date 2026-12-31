import { expect, test } from 'bun:test';
import { intendedMachineId } from '@codecast/web/lib/machinePicker';
import { newSessionMachine, sessionMoveMachines } from './newSessionMachine';

const base = { online: true, last_seen: Date.now(), platform: 'linux', is_remote: true, local_project_roots: [] as string[] };
const mac = { ...base, device_id: 'mac', label: 'Studio', platform: 'darwin', is_remote: false };
const reserved = { ...base, device_id: 'reserved', label: 'Union CI 1', reserved_for: 'Union CI' };
const line = { ...base, device_id: 'line', label: 'Union Line 4', line_host: true };
const roster = [reserved, line, mac];
const open = (machines: typeof roster, ui: { defaultDevice?: string; lastPicked?: string } = {}, picked: string | null = null) =>
  newSessionMachine(machines, { picked, intended: intendedMachineId(machines, ui), projectPath: '' });
const ids = (r: ReturnType<typeof open>) => r.devices.map((d) => d.device_id).sort();

test('dedicated workers are not offered', () => {
  expect(ids(open(roster))).toEqual(['mac']);
});

test('a worker saved as the default is named and stamped, never shown as Auto', () => {
  const r = open(roster, { defaultDevice: 'reserved' });
  expect(r.targetDeviceId).toBe('reserved');
  expect(r.selectedDevice?.label).toBe('Union CI 1');
  expect(ids(r)).toEqual(['mac', 'reserved']);
});

test('a line host picked last is named and stamped', () => {
  const r = open(roster, { lastPicked: 'line' });
  expect(r.targetDeviceId).toBe('line');
  expect(r.selectedDevice?.label).toBe('Union Line 4');
});

test('a line host that is the only machine still shows its row, left to routing', () => {
  const r = open([line]);
  expect(r.selectedDevice?.device_id).toBe('line');
  expect(r.targetDeviceId).toBeUndefined();
});

test('a hand pick is stamped, and the default stays listed beside it', () => {
  const r = open(roster, { defaultDevice: 'reserved' }, 'mac');
  expect(r.targetDeviceId).toBe('mac');
  expect(r.defaultDeviceId).toBe('reserved');
  expect(ids(r)).toEqual(['mac', 'reserved']);
});

test("another team's pool is not offered, and a pool's member is stamped even when it is the default", () => {
  const pooled = { ...base, device_id: 'pooled', label: 'Worker 1', routing_pool: { team: 'a', name: 'Workers' } };
  const args = { picked: null, intended: null, projectPath: '' };
  expect(newSessionMachine([mac, pooled], { ...args, team: 'b' }).devices.map((d) => d.device_id)).toEqual(['mac']);
  expect(newSessionMachine([pooled], { ...args, team: 'a', picked: 'pooled' }).targetDeviceId).toBeUndefined();
  expect(newSessionMachine([pooled], { ...args, team: 'a', picked: 'pooled', pool: true }).targetDeviceId).toBe('pooled');
});

test('moving a session offers no CI, line or held machine, and keeps the one it is on', () => {
  const held = { ...base, device_id: 'held', label: 'Codecast Worker 1', reserved_for: 'records: kept' };
  const worker = { ...base, device_id: 'worker', label: 'Codecast Worker 2' };
  const all = [held, worker, ...roster];
  expect(sessionMoveMachines(all, 'mac').map((d) => d.device_id)).toEqual(['mac', 'worker']);
  expect(sessionMoveMachines(all, 'held').map((d) => d.device_id).sort()).toEqual(['held', 'mac', 'worker']);
  expect(sessionMoveMachines(all, null).map((d) => d.device_id)).toEqual(['mac', 'worker']);
});
