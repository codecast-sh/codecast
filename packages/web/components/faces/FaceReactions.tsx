import { useRef, useState } from "react";
import { SmilePlus } from "lucide-react";
import { CALL_REACTION_BADGE_MS, type CallReactionBadge, type CallReactionEmoji } from "@codecast/shared/contracts/callReactions";
import { reactionForKeyEvent, sendCallReaction, useCallReactionBadge } from "../../lib/calls/callReactions";
import { claimKeys } from "../../shortcuts/keyOwnership";
import { useT } from "../../hooks/useI18n";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { ReactionAnnouncer, ReactionPicks } from "../calls/CallReactions";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import "../calls/reactions.css";

// EMOJI REACTIONS ON THE FACE ROW.
//
// The row of faces is the call for most of its life: the stage opens only
// when somebody asks for it. So a reaction has to land here too, and be
// sendable from here, or it is a feature of a surface nobody has open.
//
//   FaceReaction       a mark on the face of whoever reacted, on the circle's
//                      edge like the count and the mute badge. A face this
//                      small has no room for an emoji to fly, so the mark is
//                      the whole of it: it pops for each reaction and counts
//                      a run of the same one.
//   CardReactionButton beside mute and Leave on the live card, in the header.
//                      The float is a window cut to the size of its faces,
//                      with nowhere for a tray to open, so it shows reactions
//                      and sends none: the stage and the header send.

function Mark({ badge }: { badge: CallReactionBadge }) {
  // Read once, as the mark mounts: a seat that redraws mid stay carries on.
  const [age] = useState(() => Math.max(0, Date.now() - badge.at));
  const style = { "--rx-hold": `${CALL_REACTION_BADGE_MS}ms`, "--rx-age": `${age}ms` } as React.CSSProperties;
  return (
    <span className="face-rx" style={style} aria-hidden="true" data-reaction-badge={badge.emoji}>
      <span>{badge.emoji}</span>
      {badge.count > 1 && <span className="face-rx-count">×{badge.count}</span>}
    </span>
  );
}

/** The latest reaction of the person this face stands for, pinned to it. */
export function FaceReaction({ identity }: { identity: string }) {
  const badge = useCallReactionBadge(identity);
  return badge ? <Mark key={badge.id} badge={badge} /> : null;
}

const send = (emoji: CallReactionEmoji) => void sendCallReaction(emoji);

/** React from the live card. The tray stays open while it is being tapped,
 *  and takes the number keys while it holds focus. */
export function CardReactionButton() {
  const [open, setOpen] = useState(false);
  const t = useT();
  const trayRef = useRef<HTMLDivElement>(null);
  // The number keys while focus is in the tray, claimed in the app's first
  // key listener: the page behind the card is in view and may hold a decision
  // card that answers to the same digits.
  useWatchEffect(() => {
    if (!open) return;
    return claimKeys((e) => {
      if (!trayRef.current?.contains(e.target as Node | null)) return false;
      // Focus is in the tray itself, so there is no field to spare.
      const emoji = reactionForKeyEvent({ key: e.key, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, repeat: e.repeat, target: null });
      if (!emoji) return false;
      e.preventDefault();
      send(emoji);
      return true;
    });
  }, [open]);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      {/* The stage is usually shut: this is what says reactions aloud then. */}
      <ReactionAnnouncer />
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`engagement-card-toggle${open ? " is-open" : ""}`}
          data-card-action="react"
          aria-label={t("React")}
          title={t("React")}
        >
          <SmilePlus className="h-3.5 w-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="center"
        sideOffset={8}
        role="toolbar"
        aria-label={t("Reactions")}
        ref={trayRef}
        className="flex w-auto items-end gap-0.5 rounded-full px-2 pb-1.5 pt-2"
      >
        <ReactionPicks onSend={send} label={t} />
      </PopoverContent>
    </Popover>
  );
}
