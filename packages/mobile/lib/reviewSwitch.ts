// A consequential press on the phone: the web's own ledger (consequential/ConsequentialSwitch) read out in the app's
// dialog, its confirm naming the act. A blocked one has nothing to confirm: what its rows open stands in its place.
import type { SwitchLedger } from '@codecast/web/components/consequential/ConsequentialSwitch';
import { ledgerLines } from '@codecast/web/components/consequential/roleOnline';
import { tActive } from '@codecast/shared/i18n';
import { appAlert } from './popups';

/** The things a row covers, each on a line under it. */
const listed = (l: SwitchLedger): SwitchLedger => ({ ...l, rows: l.rows.map((r) => (r.list?.length ? { ...r, v: [r.v, ...r.list.map((x) => `• ${x}`)].join('\n') } : r)) });

/** A ledger read out: what it is about, then what the press does, a line apart. */
export const reviewWords = (l: SwitchLedger): string => [[l.subject, l.blocked].filter(Boolean).join('\n'), ledgerLines(listed(l)).join('\n')].filter(Boolean).join('\n\n');

export function reviewSwitch(l: SwitchLedger, onConfirm: () => void, destructive?: boolean): void {
  appAlert(l.name, reviewWords(l), [
    { text: l.keep ?? tActive('Not now'), style: 'cancel' },
    ...(l.blocked ? l.rows.flatMap((r) => (r.act ? [{ text: r.act.label, onPress: r.act.press }] : [])) : [{ text: l.confirm, ...(destructive ? { style: 'destructive' as const } : {}), onPress: onConfirm }]),
  ]);
}
