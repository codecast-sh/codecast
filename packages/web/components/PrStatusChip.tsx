// The pull request a session is shepherding, as one chip.
//
// The inbox card and the thread state panel above the composer both show it,
// so it lives here once. It wears the face every pull request wears
// (lib/prStateGlyph): its glyph says where it is in its life, the glyph after
// the number what it waits on, and the color whose problem that is (green
// clear, red broke, orange and yellow waiting on a person or on checks). Its
// words are the tooltip. A settled one (closed, or merged and live) dims. In
// the panel a merged one reads its deploy and says how far it got until live.
import React, { useState } from "react";
import Link from "next/link";
import { GitPullRequest } from "lucide-react";
import type { ReachState } from "@codecast/shared/contracts/deployReach";
import { accentSoft, accentVar } from "../lib/externalEvents";
import { CI_WORDS, LINKED_PR_LOOK, showsCi, type LinkedPr } from "../lib/sessionPullRequests";
import type { PrStatus } from "../store/inboxStore";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { KEEP_DRAG_OFF_CARD, KEEP_OFF_CARD } from "../lib/keepOffCard";
import { repoObjectId } from "../lib/entityLinks";
import { useDeployReach } from "../hooks/useDeployReach";
import { prFace } from "../lib/prStateGlyph";
import { prFaceKey, type CardPrs } from "../lib/prCardChoice";
import { prLink } from "../lib/watchedPrLink";
import { WatchMark, WatchWords } from "./WatchMark";
import { useWatchSay } from "../hooks/useWatchSay";
import type { WatchCard } from "@codecast/shared/contracts/watchedPr";

type ChipProps = {
  status: PrStatus | null | undefined;
  size?: "card" | "panel";
  className?: string;
  hover?: string;
  /** Draw the face only, for a row that is itself the link. */
  plain?: boolean;
  /** A merged pull request's deploy reach; the panel reads it live, a card (drawn from props, maybe days old) never. */
  reach?: ReachState | null;
};

export function PrStatusChip(props: ChipProps) {
  const { status, size = "card", className = "", hover, plain = false, reach } = props;
  const say = useWatchSay(status?.watch);
  if (!status) return null;
  if (size === "panel" && status.state === "merged" && reach === undefined) return <ReachedChip {...props} />;
  const face = prFace(status.state, reach);
  const { Pr, After, accent } = face;
  const icon = size === "panel" ? "w-3 h-3" : "w-2.5 h-2.5";
  const link = prLink(status);
  const body = (
    <>
      <Pr aria-hidden className={`${icon} shrink-0`} />
      <span className="tabular-nums">#{status.number}</span>
      {After && <After aria-hidden data-pr-state={face.state} className={`${icon} shrink-0`} strokeWidth={face.state === "ci_red" ? 3 : 2.25} />}
      <span className="sr-only">{face.phrase}{say && say.group !== "panel" ? `. ${say.words}` : ""}</span>
    </>
  );
  const chip = `inline-flex items-center gap-[3px] px-1 py-0 rounded border font-semibold text-meta ${face.settled ? "opacity-60" : ""} ${className}`;
  const style = {
    color: accentVar(accent),
    background: accentSoft(accent, 12),
    borderColor: accentSoft(accent, 35),
  };
  // A rate limit or a machine that is off ends by itself: said on hover, with no mark.
  const title = `${hover ?? `${status.repository} #${status.number}${status.title ? ` — ${status.title}` : ""}\n${face.phrase}`}${say?.group === "hover" ? `\n${say.words}` : ""}`;
  // What only the person can mend is its own target beside the number, so a press on the number still opens GitHub.
  const mark = status.watch && say?.group === "card" && !plain ? <WatchMark watch={status.watch} say={say} /> : null;
  if (mark && link) {
    const inner = "inline-flex items-center gap-[3px] hover:brightness-110";
    return (
      <span className={chip} style={style} data-pr-state={face.state}>
        {link.external
          ? <a href={link.href} target="_blank" rel="noopener noreferrer" className={inner} title={title} data-pr-external onClick={(e) => e.stopPropagation()}>{body}</a>
          : <Link href={link.href} className={inner} title={title} onClick={(e) => e.stopPropagation()}>{body}</Link>}
        {mark}
      </span>
    );
  }
  if (!link || plain) {
    return (
      <span className={chip} style={style} title={title} data-pr-state={face.state}>
        {body}
      </span>
    );
  }
  // The chip sits inside a clickable session card; opening the PR must not also open the session behind it.
  if (link.external) {
    return (
      <a href={link.href} target="_blank" rel="noopener noreferrer" className={`${chip} hover:brightness-110`} style={style} title={title} data-pr-state={face.state} data-pr-external onClick={(e) => e.stopPropagation()}>
        {body}
      </a>
    );
  }
  return (
    <Link
      href={link.href}
      className={`${chip} hover:brightness-110`}
      style={style}
      title={title}
      data-pr-state={face.state}
      // The chip sits inside a clickable session card; opening the PR must not
      // also open the session behind it.
      onClick={(e) => e.stopPropagation()}
    >
      {body}
    </Link>
  );
}

/** The panel's merged chip, once its deploy reach is read live. */
function ReachedChip(props: ChipProps) {
  const status = props.status!;
  const reach = useDeployReach(repoObjectId({ type: "pr", repository: status.repository, number: status.number }));
  return <PrStatusChip {...props} reach={reach?.state ?? null} />;
}

function linkedPrHover(pr: LinkedPr): string {
  // What the shepherd wrote of it says more than open and closed: its words, and no word of how the session met it.
  if (pr.face) return `${pr.repository} #${pr.number}${pr.title ? ` — ${pr.title}` : ""}\n${prFace(pr.face).phrase}`;
  const state = LINKED_PR_LOOK[pr.state].label;
  const ci = showsCi(pr) && pr.ci ? `, ${CI_WORDS[pr.ci].words}` : "";
  const how = pr.tier === "committed" ? "Has this session's commits" : "This session was on its branch";
  return `${pr.repository} #${pr.number}${pr.title ? ` — ${pr.title}` : ""}\n${state[0].toUpperCase()}${state.slice(1)}${ci}\n${how}`;
}

function LinkedChip({ pr, size, plain }: { pr: LinkedPr; size: "card" | "panel"; plain?: boolean }) {
  return (
    <PrStatusChip
      size={size}
      plain={plain}
      className={`shrink-0 ${pr.tier === "observed" ? "border-dashed opacity-75" : ""}`}
      status={{ pr_id: pr.id, repository: pr.repository, number: pr.number, title: pr.title, state: prFaceKey(pr), at: 0, ...(pr.watch ? { watch: pr.watch } : {}) }}
      hover={linkedPrHover(pr)}
    />
  );
}

/**
 * A session's card draws one pull request, the one that most needs something (lib/prCardChoice), and a count of the
 * rest that opens them all. Alone, the chip is all there is.
 */
export function CardPrChips({ prs, size = "card", className = "", inCard = true }: { prs: CardPrs; size?: "card" | "panel"; className?: string; inCard?: boolean }) {
  if (!prs.lead) return null;
  return (
    <span data-card-prs={prs.all.length} className={`inline-flex items-center gap-1 min-w-0 ${className}`}>
      <LinkedChip pr={prs.lead} size={size} />
      <PrCount prs={prs} inCard={inCard} />
    </span>
  );
}

/** "+N": the pull requests behind the one a card draws. A press opens all of them, the one drawn too, in the order that chose it. */
export function PrCount({ prs, inCard = true }: { prs: CardPrs; inCard?: boolean }) {
  const [open, setOpen] = useState(false);
  if (!prs.more) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-card-prs-more={prs.more}
          {...(inCard ? KEEP_DRAG_OFF_CARD : KEEP_OFF_CARD)}
          aria-label={`${prs.all.length} pull requests`}
          title={`${prs.all.length} pull requests`}
          className="shrink-0 inline-flex items-center gap-0.5 px-1 rounded text-meta tabular-nums text-sol-text-dim hover:text-sol-text hover:bg-sol-bg-highlight"
        >
          <GitPullRequest aria-hidden className="w-2.5 h-2.5" />
          +{prs.more}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[min(24rem,calc(100vw-1.5rem))] p-1" {...KEEP_OFF_CARD}>
        <div className="max-h-[min(22rem,60vh)] overflow-y-auto" data-card-prs-list>
          {/* "panel" so a merged row reads its reach live, as a chip beside the count does:
              the list mounts only while open, so the read is fresh, not a card's stale row. */}
          {prs.all.map((pr) => (
            <PrListRow key={pr.id} repository={pr.repository} number={pr.number} title={pr.title} watch={pr.watch} onOpen={() => setOpen(false)} chip={<LinkedChip pr={pr} size="panel" plain />} />
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** A row of the full list: the chip, then the title. What the person must mend is a target of its own at the row's end (a link cannot hold a link); `words` (the panel's list) adds a word or two of any stop. */
export function PrListRow({ repository, number, title, chip, onOpen, watch, words = false }: { repository: string; number: number; title?: string | null; chip: React.ReactNode; onOpen: () => void; watch?: WatchCard; words?: boolean }) {
  const say = useWatchSay(watch);
  const link = prLink({ repository, number, watch });
  const mark = watch && say?.group === "card" ? <WatchMark watch={watch} say={say} /> : null;
  const note = words ? <WatchWords say={say} /> : null;
  const row = "flex items-center gap-2 px-2 py-1 rounded min-w-0";
  const body = (
    <>
      {chip}
      <span className="min-w-0 flex-1 truncate text-[12.5px] text-sol-text-secondary">{title ?? repository}</span>
      {say && say.group !== "panel" && <span className="sr-only">{say.words}</span>}
    </>
  );
  const extras = mark || note;
  const open = (e: React.MouseEvent) => { e.stopPropagation(); onOpen(); };
  const main = link?.external
    ? <a href={link.href} target="_blank" rel="noopener noreferrer" draggable={false} onClick={open} className={`${row} ${extras ? "flex-1" : ""} hover:bg-sol-bg-highlight`} title={say?.group === "hover" ? say.words : undefined}>{body}</a>
    : link
      ? <Link href={link.href} draggable={false} onClick={open} className={`${row} ${extras ? "flex-1" : ""} hover:bg-sol-bg-highlight`}>{body}</Link>
      : <div className={`${row} ${extras ? "flex-1" : ""}`}>{body}</div>;
  if (!extras) return main;
  return <div className="flex items-center gap-2 min-w-0 pr-2">{main}{note}{mark && <span onClick={(e) => e.stopPropagation()}>{mark}</span>}</div>;
}

/**
 * The panel above the composer: every pull request the session touches, as
 * one stack. The lead (the one that most needs something, lib/prCardChoice)
 * shows its chip; the rest sit behind it as card edges in their own colors,
 * with a count. Alone, the chip is the link; stacked, a press opens the whole list.
 */
export function PrStack({ prs }: { prs: CardPrs }) {
  const [open, setOpen] = useState(false);
  const say = useWatchSay(prs.lead?.watch);
  const total = prs.all.length;
  if (!prs.lead) return null;
  const lead = <LinkedChip pr={prs.lead} size="panel" plain={total > 1} />;
  // The panel says what stopped the lead in a word or two. Alone, the chip carries the mark that leads to the fix; in a
  // stack (a button, which cannot hold a link) the mark stands beside it.
  if (total === 1) return <span className="shrink-0 inline-flex items-center gap-1">{lead}<WatchWords say={say} /></span>;
  const mark = prs.lead.watch && say?.group === "card" ? <WatchMark watch={prs.lead.watch} say={say} /> : null;
  const behind = prs.all.slice(1, 3);
  return (
    <span className="shrink-0 inline-flex items-center gap-1">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-pr-stack={total}
            aria-label={`${total} pull requests`}
            title={`${total} pull requests`}
            className="group/stack shrink-0 inline-flex items-center gap-1 rounded hover:brightness-110"
          >
            <span className="relative inline-flex">
              {behind.map((pr, i) => {
                const accent = prFace(prFaceKey(pr)).accent;
                const step = (behind.length - i) * 2;
                return (
                  <span
                    key={pr.id}
                    aria-hidden
                    className="absolute inset-0 rounded border transition-transform duration-150 ease-out"
                    style={{ transform: `translate(${step}px, -${step}px)`, borderColor: accentSoft(accent, 30), background: "var(--sol-bg)", zIndex: i }}
                  />
                );
              })}
              <span className="relative" style={{ zIndex: behind.length }}>{lead}</span>
            </span>
            <span className="pl-1 text-meta tabular-nums text-sol-text-dim group-hover/stack:text-sol-text-muted">+{total - 1}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-[min(24rem,calc(100vw-1.5rem))] p-1">
          <div className="max-h-[min(22rem,60vh)] overflow-y-auto" data-pr-stack-list>
            {prs.all.map((pr) => (
              <PrListRow key={pr.id} repository={pr.repository} number={pr.number} title={pr.title} watch={pr.watch} words onOpen={() => setOpen(false)} chip={<LinkedChip pr={pr} size="card" plain />} />
            ))}
          </div>
        </PopoverContent>
      </Popover>
      {mark}
      <WatchWords say={say} />
    </span>
  );
}
