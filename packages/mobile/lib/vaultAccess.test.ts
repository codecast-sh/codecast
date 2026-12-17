import { describe, expect, test } from 'bun:test';
import type { AccessSummary } from '@codecast/shared/contracts/secretAccess';
import { accessChip, accessLines, accessWho, isLocked, lockedLast } from './vaultAccess';

const PAYMENTS: AccessSummary = {
  team: 'none',
  grants: [
    { to: { group: 'g1' }, role: 'manage', name: 'Payments', people: 4 },
    { to: { user: 'u2' }, role: 'use', name: 'Ana' },
    { to: { user: 'u3' }, role: 'use', name: 'Raj' },
  ],
};

describe('vault access on the phone', () => {
  test('the chip is the first grant and +N, or Everyone when the team has a role', () => {
    expect(accessChip(PAYMENTS)).toEqual({ first: 'Payments', more: 2 });
    expect(accessChip({ team: 'use', grants: [PAYMENTS.grants[0]!] })).toEqual({ first: 'Everyone', more: 1 });
    expect(accessChip({ team: 'none', grants: [] })).toEqual({ first: 'Only managers', more: 0 });
  });

  test('the sheet lists everyone in the team, then each group with its people and each person, with roles', () => {
    expect(accessLines(PAYMENTS, 'Acme')).toEqual([
      { who: 'Everyone in Acme', role: 'No access' },
      { who: 'Payments · 4 people', role: 'Can manage' },
      { who: 'Ana', role: 'Can use' },
      { who: 'Raj', role: 'Can use' },
    ]);
  });

  test("a locked row's subtitle names who has it, groups with their people count", () => {
    expect(accessWho(PAYMENTS)).toBe('Payments (4), Ana, Raj');
    expect(accessWho({ team: 'use', grants: [] })).toBe('Everyone');
    expect(accessWho({ team: 'none', grants: [] })).toBe('Only managers');
  });

  test('locked rows go last and keep their order; status or the locked flag marks one', () => {
    const rows = [
      { id: 'a', status: 'locked' as const },
      { id: 'b', status: 'ready' as const },
      { id: 'c', status: 'ready' as const, locked: true },
      { id: 'd', status: 'ready' as const },
    ];
    expect(lockedLast(rows).map((r) => r.id)).toEqual(['b', 'd', 'a', 'c']);
    expect(isLocked({ status: 'ready' })).toBe(false);
  });
});
