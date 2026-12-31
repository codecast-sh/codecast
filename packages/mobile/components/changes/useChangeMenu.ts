// What a change's ⋯ holds past its own link (docs/architecture/changes.md CH12, CH14): its public link, and Drop until it
// lands. Opening it to anyone, putting new words on that link and dropping it are reviewed first, in the web's own words
// (consequential/changeLedgers); closing the link is one press.
import { useAction } from 'convex/react';
import { api } from '@codecast/convex/convex/_generated/api';
import { policyTeamOf } from '@codecast/shared/contracts';
import { publicUrl, sharePath } from '@codecast/shared/entities';
import { tActive } from '@codecast/shared/i18n';
import { canKeepPull, dropLedger } from '@codecast/web/components/consequential/changeLedgers';
import { useDecisionRow } from '@codecast/web/hooks/useDecisionRow';
import { useT } from '@codecast/web/hooks/useI18n';
import { canDrop, dropFacts, settledCard } from '@codecast/web/lib/changes/page';
import type { CodeChangeView } from '@codecast/web/lib/changes/record';
import { serverErrorText } from '@codecast/web/lib/errorCause';
import { usePolicyRefusal } from '@codecast/web/lib/managedPolicy';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { appAlert, appPrompt, showActionSheet, type SheetItem } from '@/lib/popups';
import { newWordsLedger, publicLinkLedger } from '@/lib/changeScreen';
import { reviewSwitch, reviewWords } from '@/lib/reviewSwitch';
import { canMakeSecret, secretToken } from '@/lib/secretToken';
import { shareLink } from '@/lib/shareLink';
import { refused } from './refused';

/** `live`: the change's own read stands. Without it nothing here stops, closes or drops anything. */
export function useChangeMenu(change: CodeChangeView, live: boolean): SheetItem[] {
  const t = useT();
  const closePull = useAction(api.prCli.close);
  const noPublic = usePolicyRefusal('public_sharing_disabled', policyTeamOf('code_changes', change as Parameters<typeof policyTeamOf>[1]));
  // Whether a yes stands for it is what its answered card says.
  const answered = useDecisionRow(canDrop(change) ? settledCard(change) : null);
  // Until its own read is held, nothing says whether it is public or what a Drop would stop.
  if (change.runs === undefined) return [];

  const open = (token: string) => shareLink(publicUrl(sharePath('change', token)));
  const turnOn = () => {
    if (noPublic) return appAlert(t('Public links are off'), noPublic);
    reviewSwitch(publicLinkLedger(change, t), () => {
      const token = secretToken();
      if (!token) return;
      useInboxStore.getState().shareCodeChange(change.short_id, token).then(() => open(token), refused);
    });
  };
  const token = change.share_token;
  const words = newWordsLedger(change, t);
  const share = (next: string | null) => { useInboxStore.getState().shareCodeChange(change.short_id, next).catch(refused); };
  const anyone = t('Opens for anyone with the link');
  // A phone with no secure source of randomness may not make a link whose token is its only secret.
  const publicLink: SheetItem[] = token
    ? [
        { label: t('Share the public link'), detail: anyone, icon: 'globe', onPress: () => open(token) },
        ...(words ? [{ label: t('Update the public link'), detail: t('Its words have changed since'), icon: 'refresh-cw' as const, onPress: () => reviewSwitch(words, () => share(token)) }] : []),
        { label: t('Turn off the public link'), icon: 'x-circle', onPress: () => share(null) },
      ]
    : canMakeSecret() ? [{ label: t('Public link'), detail: anyone, icon: 'globe', onPress: turnOn }] : [];

  const facts = dropFacts(change, answered);
  const drop = async (keep: boolean, why: string) => {
    const store = useInboxStore.getState();
    let pull: { repository: string; number: number } | null | undefined;
    try {
      pull = (await (why ? store.dropCodeChange(change.short_id, why) : store.dropCodeChange(change.short_id)))?.pull_request;
    } catch (e) {
      return refused(e);
    }
    if (keep || !pull || !facts.pull) return;
    // The change is dropped by now, so whatever stops its pull request closing is said of the pull request alone.
    const stands = await closePull(pull).then((said) => (said as { error?: string } | null | undefined)?.error, serverErrorText);
    if (stands) appAlert(tActive('The pull request is still open'), tActive('{id} is dropped, and #{number} is still open: {why}', { id: change.short_id, number: pull.number, why: stands }));
  };
  /** `keep`: its pull request stays open. The change is dropped either way. The review takes a line of why, as the web's does; none is needed. */
  const reviewDrop = (keep: boolean) => {
    const ledger = dropLedger(change, facts, keep, t);
    appPrompt(ledger.name, { message: reviewWords(ledger), placeholder: t('Why (optional)'), confirm: ledger.confirm, destructive: true, optional: true, onSubmit: (why) => void drop(keep, why.trim()) });
  };
  const pressDrop = () => {
    if (!canKeepPull(facts)) return reviewDrop(false);
    showActionSheet(t('Drop {id}', { id: change.short_id }), [
      { label: t('Close #{number}', { number: facts.pull!.number }), icon: 'x-circle', destructive: true, onPress: () => reviewDrop(false) },
      { label: t('Leave #{number} open', { number: facts.pull!.number }), icon: 'git-pull-request', onPress: () => reviewDrop(true) },
    ]);
  };
  return [...publicLink, ...(live && canDrop(change) ? [{ label: t('Drop'), icon: 'slash' as const, destructive: true, onPress: pressDrop }] : [])];
}
