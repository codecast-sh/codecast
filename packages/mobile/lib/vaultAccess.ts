// Vault access as the phone shows it (docs/architecture/vault.md, Access): the
// chip a restricted row carries, the lines a sheet lists, and locked rows last.
// Pure, so it is tested without React Native; the web's AccessChip draws the same chip.
import { ROLE_LABEL, type AccessSummary } from '@codecast/shared/contracts/secretAccess';
import type { SecretMeta } from '@codecast/shared/contracts/secrets';

/** The chip: "Everyone" when the whole team has a role, else the first grant; "+N" counts the rest. */
export function accessChip(a: AccessSummary): { first: string; more: number } {
  if (a.team !== 'none') return { first: 'Everyone', more: a.grants.length };
  return { first: a.grants[0]?.name ?? 'Only managers', more: Math.max(0, a.grants.length - 1) };
}

/** Who has access, one line each: everyone in the team, then each group (with its people count) and person. */
export function accessLines(a: AccessSummary, teamName: string): { who: string; role: string }[] {
  return [
    { who: `Everyone in ${teamName}`, role: ROLE_LABEL[a.team] },
    ...a.grants.map((g) => ({
      who: g.to.group ? `${g.name} · ${g.people ?? 0} ${g.people === 1 ? 'person' : 'people'}` : g.name,
      role: ROLE_LABEL[g.role],
    })),
  ];
}

/** Who has access, as a locked row's subtitle: "Payments (4), Ana", led by "Everyone" when the team has a role. */
export function accessWho(a: AccessSummary): string {
  const names = a.grants.map((g) => (g.to.group ? `${g.name} (${g.people ?? 0})` : g.name));
  if (a.team !== 'none') names.unshift('Everyone');
  return names.join(', ') || 'Only managers';
}

export const isLocked = (r: Pick<SecretMeta, 'status' | 'locked'>) => r.status === 'locked' || !!r.locked;

/** Locked rows last in their section, the rest in the order they came. */
export const lockedLast = <T extends Pick<SecretMeta, 'status' | 'locked'>>(rows: T[]): T[] =>
  [...rows.filter((r) => !isLocked(r)), ...rows.filter(isLocked)];
