// The decision half of the daemon's gated snippet reconcile (chat and calls by
// team, texting by phone): given what the machine last applied and what the
// heartbeat now says, which snippets to install or disable, and what to record
// afterwards. Pure, so it is testable without a daemon; daemon.ts runs the
// `cast install` calls.
//
// The team rule lives in @platform/snippets; what codecast supplies is the predicate
// that reads a slug's enabled flag out of the local config through the catalog.
//
// For a team feature only CHANGES act. A slug the server reports the same as last time is left
// alone even if the local flag disagrees, so a human's hand `--disable` sticks
// until the team flips the feature again. A machine with nothing recorded
// treats every reported slug as a change — that is what brings a fleet that
// installed the chat snippet before the flag existed into line on its first
// beat after the upgrade. A slug this binary's catalog does not know is
// recorded but never acted on: the server may report features it does not ship.
//
// A feature that `needs` something of the person's own (texting: a paired
// phone) reads the flag instead of the change: on while the need is met unless
// the person said no here (the flag is false), off while it is not. An
// automatic off then clears the flag (`undecided`), so a false is always the
// person's word and outlives unpairing. Reading the flag also means a machine
// whose older binary recorded the phone before it knew the feature still turns
// it on after its update.
import { snippetBySlug } from "@codecast/shared/contracts";
import { planGatedSnippets as planGatedSnippetsWith } from "@platform/snippets";

export type { GatedSnippetPlan } from "@platform/snippets";

export function planGatedSnippets(
  prev: Record<string, boolean> | undefined,
  avail: Record<string, boolean>,
  config: Record<string, unknown>,
) {
  const plan = planGatedSnippetsWith(prev, avail, (slug) => {
    const desc = snippetBySlug(slug);
    return desc ? config[desc.enabledKey] === true : undefined;
  });
  const own = Object.keys(avail).flatMap((slug) => {
    const desc = snippetBySlug(slug);
    return desc?.needs ? [{ slug, flag: config[desc.enabledKey] }] : [];
  });
  return {
    ...plan,
    actions: [
      ...plan.actions.filter((a) => !own.some((o) => o.slug === a.slug)),
      ...own.flatMap(({ slug, flag }) =>
        avail[slug] ? (flag === undefined ? [{ slug, enable: true }] : []) : flag === true ? [{ slug, enable: false }] : []),
    ],
  };
}

/** The config flag an automatic off clears, so it never reads as the person's
 *  no; null for a team feature, whose next change acts on any flag. */
export function undecidedAfterOff(slug: string): string | null {
  const desc = snippetBySlug(slug);
  return desc?.needs ? desc.enabledKey : null;
}
