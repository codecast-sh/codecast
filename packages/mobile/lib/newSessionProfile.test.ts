import { describe, expect, test } from 'bun:test';
import { NO_PROFILE, newSessionProfile, type ProfileMachine } from './newSessionProfile';

const claude = { hash: 'a', collected_at: 1, can_launch: true, profiles: [{ id: 'claude-go', models: [{ id: 'kimi-k3.1-pro', aliases: [] as never[] }] }] };
const codex = { hash: 'b', collected_at: 1, can_launch: true, profiles: [{ id: 'work', models: [{ id: 'gpt-6-astra', name: 'Astra' }] }, { id: 'home', models: [] }] };
const machine: ProfileMachine = { claude_profiles: claude, codex_profiles: codex, agent_profile_looks: { codex: { work: { name: 'Work', color: 'blue' } } } };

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
});
