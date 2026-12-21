import { useCallback, useRef, useState, type CSSProperties, useLayoutEffect } from "react";
import { SmilePlus } from "lucide-react";
import {
  CALL_REACTIONS,
  CALL_REACTION_BADGE_MS,
  CALL_REACTION_FLOAT_MS,
  CALL_REACTION_LABELS,
  callReactionAnnouncement,
  callReactionLane,
  callReactionToSay,
  callReactionScatter,
  type CallReaction,
  type CallReactionBadge,
  type CallReactionEmoji,
} from "@codecast/shared/contracts/callReactions";
import { reactionForKeyEvent, sendCallReaction, trayShift, useCallReactionBadge, useCallReactions, useCallReactionsOf } from "../../lib/calls/callReactions";
import { claimKeys } from "@platform/keys";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { KeyCap } from "../KeyCap";
import { STAGE_CTL, STAGE_CTL_IDLE } from "./stageHost";
import "./reactions.css";

// EMOJI REACTIONS ON THE STAGE.
//
// Two halves, for the two things a person does with a reaction:
//
//   sending   ReactionControl, one button in the control bar. It opens a tray
//             of the set, and the tray stays open while they tap, because a
//             reaction is rarely one tap: applause is five. The number keys
//             send the same set with the tray shut, so answering whoever is
//             talking never takes the eyes off them.
//   seeing    PersonReactions, drawn on whatever stands for a person (a video
//             tile, a face, a row). The emoji rises from the person who sent
//             it and their latest stays pinned to them for a few seconds, so
//             nobody reads a name off a lane at the edge of the screen and a
//             glance a moment late still finds it.
//
// Like the views that mount it (StageViews), nothing here reads the app's
// store: a member's stage and a guest's page draw the same thing, off the
// reactions module's own list.

/** How long ago this was, read once when the element mounts: a tile that
 *  remounts (a change of layout) picks a reaction up where it is instead of
 *  playing it again. */
function useAgeAtMount(at: number): number {
  return useState(() => Math.max(0, Date.now() - at))[0];
}

/** One emoji in flight, or nothing once it has flown. */
function Float({ r, lane }: { r: CallReaction; lane: boolean }) {
  const age = useAgeAtMount(r.at);
  if (age >= CALL_REACTION_FLOAT_MS) return null;
  return (
    <span className="call-rx-float" style={{ ...floatStyle(r, lane), animationDelay: `-${age}ms` }}>
      {r.emoji}
    </span>
  );
}

/** The latest reaction and the count of its run, pinned for its stay. */
function Pinned({ badge }: { badge: CallReactionBadge }) {
  const age = useAgeAtMount(badge.at);
  return (
    <span className="call-rx-badge" style={{ ...HOLD, "--rx-age": `${age}ms` } as CSSProperties} data-reaction-badge={badge.emoji}>
      <span>{badge.emoji}</span>
      {badge.count > 1 && <span className="call-rx-count">×{badge.count}</span>}
    </span>
  );
}

function floatStyle(r: CallReaction, lane: boolean): CSSProperties {
  // Up a side of a tile, never through the middle, where the person's face
  // is. Off a round face it rises clear of them, so anywhere above will do.
  const x = lane ? callReactionLane(r.id) : callReactionScatter(r.id, 1) * 2 - 1;
  return {
    "--rx-x": x.toFixed(2),
    "--rx-sway": `${Math.round((callReactionScatter(r.id, 2) * 2 - 1) * 22)}px`,
    "--rx-tilt": `${Math.round((callReactionScatter(r.id, 3) * 2 - 1) * 16)}deg`,
    "--rx-ms": `${CALL_REACTION_FLOAT_MS}ms`,
  } as CSSProperties;
}

const HOLD = { "--rx-hold": `${CALL_REACTION_BADGE_MS}ms` } as CSSProperties;

/**
 * One person's reactions, on them.
 *
 * `tile` and `face` are a layer over a positioned parent (a video or voice
 * cell; a round avatar). `inline` is for a row of names: the badge alone,
 * in the line, and only while the person has a reaction up.
 */
export function PersonReactions({ identity, variant }: { identity: string; variant: "tile" | "face" | "inline" | "mark" }) {
  const mine = useCallReactionsOf(identity);
  const badge = useCallReactionBadge(identity);
  if (!badge) return null;
  const pinned = <Pinned key={badge.id} badge={badge} />;
  // Read out once by ReactionControl's live region, not once per place the
  // person is drawn (Speaker view draws them twice).
  // Rows sit a line apart: an emoji rising out of one lands on the name
  // above it and reads as that person's. In a row the badge alone pops, once
  // per reaction.
  // A screen share is its sharer's tile, and what they share is the thing
  // being looked at: the badge alone, in the corner, nothing flying over it.
  if (variant === "mark") {
    return (
      <span className="call-rx call-rx--tile" aria-hidden="true" data-reactions-of={identity}>
        {pinned}
      </span>
    );
  }
  if (variant === "inline") {
    return (
      <span className="call-rx-inline" aria-hidden="true" data-reactions-of={identity}>
        {pinned}
      </span>
    );
  }
  return (
    <span className={`call-rx call-rx--${variant}`} aria-hidden="true" data-reactions-of={identity}>
      {mine.map((r) => (
        <Float key={r.id} r={r} lane={variant === "tile"} />
      ))}
      {pinned}
    </span>
  );
}

// Every control that sends reactions mounts an announcer (the stage's bar,
// the header's card), and both can be on the page at once. One speaks: the
// first to mount, and the next in line when that one goes.
let speaker: object | null = null;
const understudies = new Set<() => void>();

/** Says each new reaction of somebody else's to a screen reader, once,
 *  whoever draws it and however many controls are mounted. */
export function ReactionAnnouncer() {
  const [me] = useState(() => ({}));
  const [speaks, setSpeaks] = useState(false);
  useWatchEffect(() => {
    const step = () => {
      if (speaker) return;
      speaker = me;
      setSpeaks(true);
    };
    understudies.add(step);
    step();
    return () => {
      understudies.delete(step);
      if (speaker !== me) return;
      speaker = null;
      for (const next of understudies) next();
    };
  }, [me]);
  const last = callReactionToSay(useCallReactions());
  return (
    <span className="sr-only" aria-live="polite" aria-atomic="true">
      {speaks && last ? callReactionAnnouncement(last) : ""}
    </span>
  );
}

/** The set, as buttons in the tray's order, each with the number key that
 *  sends it. Whoever draws the tray gives it its plate and its place, and,
 *  inside the app, its language (`label`: the app's translator, which reads
 *  the store the guest page and the stage must not). */
export function ReactionPicks({ onSend, label = (s) => s }: { onSend: (emoji: CallReactionEmoji) => void; label?: (name: string) => string }) {
  return (
    <>
      {CALL_REACTIONS.map((emoji, i) => (
        <button
          key={emoji}
          type="button"
          onClick={() => onSend(emoji)}
          className="call-rx-pick flex w-9 flex-col items-center gap-1 rounded-lg px-1 text-[22px] leading-none"
          title={label(CALL_REACTION_LABELS[emoji])}
          aria-label={label(CALL_REACTION_LABELS[emoji])}
        >
          <span aria-hidden="true">{emoji}</span>
          <KeyCap size="xs">{i + 1}</KeyCap>
        </button>
      ))}
    </>
  );
}

/**
 * The control bar's reaction button and its tray.
 *
 * `disabled` is a stage with no room to say it to (a guest whose call is
 * resting). The number keys are the stage's for as long as this is mounted,
 * which is as long as the stage is: it covers the page, so a digit pressed
 * here must never act on what is underneath (a decision card answers to the
 * same digits).
 */
export function ReactionControl({ disabled = false }: { disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const trayRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const send = useCallback((emoji: CallReactionEmoji) => void sendCallReaction(emoji), []);

  // The tray opens centred on its button and slides along to stay on screen:
  // a guest on a phone has the button near an edge and a tray as wide as the
  // page.
  const [shift, setShift] = useState(0);
  useLayoutEffect(() => {
    if (!open || disabled) return;
    const fit = () => {
      const root = rootRef.current?.getBoundingClientRect();
      const width = trayRef.current?.offsetWidth ?? 0;
      if (!root || !width) return;
      setShift(trayShift(root.left + root.width / 2, width, window.innerWidth));
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [open, disabled]);

  // The number keys, tray open or shut. Claimed in the app's first key
  // listener, so no shortcut and no listener of the page under the stage, in
  // any phase, sees a reaction's digit. A stage with no room keeps the claim
  // and sends nothing: the page is as hidden then as ever.
  useWatchEffect(
    () =>
      claimKeys((e) => {
        const emoji = reactionForKeyEvent(e);
        if (!emoji) return false;
        e.preventDefault();
        if (!disabled) send(emoji);
        return true;
      }),
    [disabled, send],
  );

  // An open tray shuts on a press anywhere else and on Escape, which it takes
  // before the stage's own Escape (collapse) can.
  useWatchEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      // Focus on an emoji goes with the tray: hand it back to the button.
      if (trayRef.current?.contains(document.activeElement)) buttonRef.current?.focus();
      setOpen(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative flex">
      <ReactionAnnouncer />
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        ref={buttonRef}
        className={`${STAGE_CTL} disabled:pointer-events-none disabled:opacity-40 ${open ? "bg-sol-yellow/15 text-sol-yellow hover:bg-sol-yellow/25" : STAGE_CTL_IDLE}`}
        title="React"
        aria-label="React"
        aria-expanded={open}
      >
        <SmilePlus className="h-[18px] w-[18px]" />
      </button>
      {open && !disabled && (
        <div
          role="toolbar"
          aria-label="Reactions"
          ref={trayRef}
          style={{ "--rx-shift": `${shift}px` } as CSSProperties}
          className="call-rx-tray absolute bottom-full z-30 mb-3 flex items-end gap-0.5 rounded-full bg-sol-bg px-2 pb-1.5 pt-2 shadow-xl ring-1 ring-sol-text/10"
        >
          <ReactionPicks onSend={send} />
        </div>
      )}
    </div>
  );
}
