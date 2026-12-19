import { describe, expect, test } from 'bun:test';
import { NO_PROFILE, newSessionProfile, type ProfileMachine } from './newSessionProfile';

const claude = { hash: 'a', collected_at: 1, can_launch: true, profiles: [{ id: 'claude-go', models: [{ id: 'kimi-k3.1-pro', aliases: [] as never[] }] }] };
const codex = { hash: 'b', collected_at: 1, can_launch: true, profiles: [{ id: 'work', models: [{ id: 'gpt-6-astra', name: 'Astra' }] }, { id: 'home', models: [] }] };
const opencode = { hash: 'c', collected_at: 1, can_launch: true, profiles: [{ id: 'go', models: [{ id: 'opencode-go/kimi-k3' }] }, { id: 'zen', models: [] }] };
const machine: ProfileMachine = { claude_profiles: claude, codex_profiles: codex, opencode_profiles: opencode, agent_profile_looks: { codex: { work: { name: 'Work', color: 'blue' } }, opencode: { go: { name: 'Go plan', color: 'green' } } } };

describe('newSessionProfile', () => {
  test('offers a machine\'s Codex profiles on a Codex session, with looks resolved', () => {
    const p = newSessionProfile('codex', machine, NO_PROFILE, 'laptop')!;
    expect(p.profiles.map((r) => [r.id, r.name, r.color])).toEqual([['work', 'Work', 'blue'], ['home', 'home', null]]);
    expect(p.pick).toEqual(NO_PROFILE);
    expect(p.stamps).toEqual({});
  });

  test('a pick stamps the Codex profile, its own model id and the machine that offered it', () => {
    const p = newSessionProfile('codex', machine, { profile: 'work', model: 'gpt-6-astra' }, 'laptop')!;
    expect(p.stamps).toEqual({ codex_profile: 'work', model: 'gpt-6-astra', target_device_id: 'laptop' });
    expect(newSessionProfile('codex', machine, { profile: 'work', model: 'other' }, 'laptop')!.stamps).toEqual({ codex_profile: 'work', model: undefined, target_device_id: 'laptop' });
  });

  test('a profile the machine lacks reads as the default account and stamps nothing', () => {
    const p = newSessionProfile('codex', machine, { profile: 'gone', model: null }, 'laptop')!;
    expect(p.pick).toEqual(NO_PROFILE);
    expect(p.stamps).toEqual({});
  });

  test('Claude keeps its own profiles and field', () => {
    const p = newSessionProfile('claude', machine, { profile: 'claude-go', model: null }, 'laptop')!;
    expect(p.profiles.map((r) => r.id)).toEqual(['claude-go']);
    expect(p.stamps).toEqual({ claude_profile: 'claude-go', model: undefined, target_device_id: 'laptop' });
  });

  test('offers nothing for another agent, a machine that cannot launch, or no machine', () => {
    expect(newSessionProfile('gemini', machine, NO_PROFILE, 'laptop')).toBeUndefined();
    expect(newSessionProfile('codex', { codex_profiles: { ...codex, can_launch: undefined } }, NO_PROFILE, 'laptop')).toBeUndefined();
    expect(newSessionProfile('codex', undefined, NO_PROFILE, null)).toBeUndefined();
    expect(newSessionProfile('codex', { claude_profiles: claude }, NO_PROFILE, 'laptop')).toBeUndefined();
  });

  test('offers a machine\'s OpenCode profiles on an OpenCode session, with their own looks', () => {
    const p = newSessionProfile('opencode', machine, NO_PROFILE, 'laptop')!;
    expect(p.profiles.map((r) => [r.id, r.name, r.color])).toEqual([['go', 'Go plan', 'green'], ['zen', 'zen', null]]);
    expect(p.stamps).toEqual({});
  });

  test('an OpenCode pick stamps opencode_profile, its own model id and the machine that offered it, and never a Codex field', () => {
    const p = newSessionProfile('opencode', machine, { profile: 'go', model: 'opencode-go/kimi-k3' }, 'laptop')!;
    expect(p.stamps).toEqual({ opencode_profile: 'go', model: 'opencode-go/kimi-k3', target_device_id: 'laptop' });
    expect(newSessionProfile('opencode', machine, { profile: 'go', model: 'other' }, 'laptop')!.stamps).toEqual({ opencode_profile: 'go', model: undefined, target_device_id: 'laptop' });
    // A Codex profile id carried over from another agent is no OpenCode profile.
    const carried = newSessionProfile('opencode', machine, { profile: 'work', model: null }, 'laptop')!;
    expect(carried.pick).toEqual(NO_PROFILE);
    expect(carried.stamps).toEqual({});
  });

  test('offers OpenCode nothing on a machine that cannot launch its profiles, or has none', () => {
    expect(newSessionProfile('opencode', { opencode_profiles: { ...opencode, can_launch: undefined } }, NO_PROFILE, 'laptop')).toBeUndefined();
    expect(newSessionProfile('opencode', { codex_profiles: codex }, NO_PROFILE, 'laptop')).toBeUndefined();
    expect(newSessionProfile('codex', { opencode_profiles: opencode }, NO_PROFILE, 'laptop')).toBeUndefined();
  });
});
