// What the phone's change screen (app/change/[id].tsx) and its changes list (app/changes.tsx) work out for themselves
// (docs/architecture/changes.md CH12, CH13). Everything else they draw is worked out by the web's own modules
// (web lib/changes/page, listGroups, recordLinks), and every status word and tone is the lifecycle's
// (shared/changeLifecycle). Pure, no React Native in it.
import { publicChangeWords, type CodeChangeRow, type CodeChangeDetail, type CodeChangeSession, type PublicChangeWords } from '@codecast/shared/contracts/codeChange';
import type { TranslateFn } from '@codecast/shared/i18n';
import type { SwitchLedger } from '@codecast/web/components/consequential/ConsequentialSwitch';
import { LIST_PARAMS, filterParams, filtersOf, type ChangeListFilters } from '@codecast/web/lib/changes/listGroups';
import { targetNow, type DeployTargetRow, type TeamDeployRow } from '@codecast/web/lib/deploys/targets';

export const shortSha = (sha: string): string => sha.slice(0, 7);

/** A reply to the session shipping a change. That session may have written several, so the message names this one. */
export const replyContent = (change: Pick<CodeChangeRow, 'short_id' | 'title'>, said: string): string => `@[${change.title.replace(/[[\]]/g, '')} ${change.short_id}]\n\n${said}`;
export const sessionName = (s: Pick<CodeChangeSession, 'title' | 'short_id'>): string | null => s.title?.trim() || s.short_id || null;

const reasonOf = (words: string) => words.replace(/^Stopped: /, '').replace(/\.$/, '').trim().toLowerCase();
/** Whether two of a run's lines give one reason: its own end is worded with "Stopped:" before what a station said. */
export const sameReason = (a: string | null | undefined, b: string | null | undefined): boolean => !!a && !!b && reasonOf(a) === reasonOf(b);

/** Why a change waiting on a target cannot be sent there from here, by the web's own rule (Journey SessionTargets); null when it can. Red CI is never offered. */
export function deployWhy(x: DeployTargetRow, deploys: ReadonlyArray<TeamDeployRow>, t: TranslateFn): string | null {
  if (targetNow(x, deploys).open) return t('A deploy is already going out');
  if (x.runs !== 'here') return t('Not sent from Codecast');
  if (x.queue.head_ci === 'failed') return t('CI failed on main');
  if (!x.can_deploy) return t('Someone else sends it');
  return x.queue.reading ? t('Reading what waits') : null;
}

type Shared = Pick<CodeChangeRow, 'short_id' | 'title' | 'title_source' | 'summary' | 'summary_source'> & Partial<Pick<CodeChangeDetail, 'share_token' | 'shared_words'>>;
const sameWords = (a: PublicChangeWords, b: PublicChangeWords) => a.title === b.title && a.summary === b.summary;
const wordRows = (w: PublicChangeWords, t: TranslateFn) => [{ k: t('Title'), v: w.title }, ...(w.summary ? [{ k: t('Summary'), v: w.summary }] : [])];

/** The review of a public link: exactly the title and the summary anyone with it reads (CH14). */
export const publicLinkLedger = (change: Shared, t: TranslateFn): SwitchLedger => ({
  name: t('Public link'),
  subject: change.short_id,
  shift: null,
  figures: [],
  rows: [{ k: t('Opens for'), v: t('Anyone with the link'), tone: 'warn' }, ...wordRows(publicChangeWords(change), t), { k: t('Also shows'), v: t('Its stages and their times') }],
  confirm: t('Turn on'),
  keep: t('Not now'),
});

/**
 * A link keeps the words it was turned on with (web changes/object/SharedWords). The review of putting the change's own
 * words on it, both in view; null while the two are the same, or no link is on.
 */
export function newWordsLedger(change: Shared, t: TranslateFn): SwitchLedger | null {
  const next = publicChangeWords(change);
  const shown = change.share_token ? change.shared_words : null;
  if (!shown || sameWords(shown, next)) return null;
  return {
    name: t('Words on the public link'),
    subject: change.short_id,
    shift: null,
    figures: [],
    rows: [
      { k: t('Shows'), v: [shown.title, shown.summary].filter(Boolean).join('\n') },
      { k: t('Now reads'), v: [next.title, next.summary].filter(Boolean).join('\n'), tone: 'warn' },
    ],
    confirm: t('Show the new words'),
    keep: t('Not now'),
  };
}

// ── the list's filters ───────────────────────────────────────────────────────

type Params = Partial<Record<string, string | string[]>>;

/** The filters an address names, or null when it names none. */
export function addressFilters(params: Params): ChangeListFilters | null {
  const get = (k: string) => (typeof params[k] === 'string' ? (params[k] as string) : null);
  return LIST_PARAMS.some((k) => get(k) !== null) ? filtersOf({ get }) : null;
}

/** The filters as the viewer's prefs keep them, in the web's address encoding (web lib/rememberedFilters), so a choice follows a person between the two. */
export const encodeListFilters = (f: ChangeListFilters): string =>
  Object.entries(filterParams(f)).flatMap(([k, v]) => (v === null ? [] : [`${k}=${encodeURIComponent(v)}`])).join('&');

export function decodeListFilters(saved: string | undefined): ChangeListFilters {
  const pairs = new Map((saved ?? '').split('&').filter(Boolean).map((p) => {
    const at = p.indexOf('=');
    return [p.slice(0, at), decodeURIComponent(p.slice(at + 1).replace(/\+/g, ' '))] as const;
  }));
  return filtersOf({ get: (k) => pairs.get(k) ?? null });
}
