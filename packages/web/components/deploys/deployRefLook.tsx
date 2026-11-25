// The part of a deploy pill that ticks: the words after a deploy's name
// (lib/deploys/deployPill). A pull request's or commit's state after its name
// is its change's track and word (components/changes/RefChangeSegment).
import { useNowWhen } from "../../hooks/useCoarseNow";
import { deployPillSuffix } from "../../lib/deploys/deployPill";

/** The words after a deploy's name in its pill. One still waiting or deploying ticks once a minute; no animation. */
export function DeployPillSuffix({ deploy }: { deploy: any }) {
  const ticks = deploy.status === "running" || deploy.status === "requested";
  const now = useNowWhen((t) => (ticks ? deployPillSuffix(deploy, t) : ""), 15_000);
  return <span className="self-baseline whitespace-nowrap">· {deployPillSuffix(deploy, now)}</span>;
}
<<<<<<< HEAD
=======

/** A pull request's state after its pill's name, in the word and color its page uses, when it has no reach to say instead. */
export function PrStateSegment({ state }: { state: PrStateKey }) {
  const meta = PR_STATE_META[state];
  // A merged pill is already dimmed green, so its word takes the pill's own color.
  return <span data-pr-state={state} className="self-baseline whitespace-nowrap shrink-0" style={state === "merged" ? undefined : { color: accentVar(meta.accent) }}>· {meta.label.toLowerCase()}</span>;
}

/** A change's reach after its pill's name. Live is the good, settled outcome, so it is a small green dot with its word on hover;
 *  every other reach is the separator deploy pills use, then glyph and word in the reach's tone. A failed deploy wears a red tint of its own. */
export function ReachSegment({ state }: { state: ReachState }) {
  if (state === "live") return <LiveDot />;
  const look = REACH_LOOK[state];
  const Icon = REACH_ICON[state];
  const failed = state === "failed";
  return (
    <span data-reach={state} className={`self-baseline inline-flex items-baseline gap-[0.2em] whitespace-nowrap shrink-0 ${TONE_TEXT[look.tone]}`}>
      ·
      <span className={`inline-flex items-baseline gap-[0.2em] ${failed ? "bg-sol-red/[0.18] rounded-[0.2em] px-[0.15em] -mx-[0.05em]" : ""}`}>
        <Icon aria-hidden className={`self-center w-[0.9em] h-[0.9em] shrink-0 ${failed ? FAILED_ICON : ""}`} />
        {look.word}
      </span>
    </span>
  );
}

/** A change that is live in production: a small green dot, named on hover. */
export function LiveDot() {
  return <span data-reach="live" role="img" aria-label="live" title="live" className="self-center w-[0.45em] h-[0.45em] rounded-full bg-sol-green shrink-0" />;
}
>>>>>>> c62f6688b (fix(web): file links, inbox, search and assorted web fixes)
