// The composer's mic, drawn the way Claude's composer draws it: a mic while
// idle, and Cancel (✕) in its place while it records (Send, Enter or Create
// finish the words and send them), with a small dot at ✕'s left edge fading in
// and out while the microphone listens, so a box already full of words still
// says the mic is on. Shown only once the person has turned dictation on
// (Settings › Voice, where the language it listens for is picked too); a person
// in any team without an OpenAI BAA sees the struck-through mic dimmed, and a
// click on it says why (the rule the server's mint applies,
// dictation.authForDictation; Settings › Voice says the same line). A start
// that failed shows the struck-through mic too (no colour needed: the
// grayscale tablet) named by its reason; useDictation says the reason once.
// Every state is one button wide, so nothing beside it moves, and the target is
// 44px on a touch screen ([data-dictate-target], app/globals.css).
// The behaviour lives in useDictation; this is only the buttons. Memoized: the
// controls a box passes are stable, so a keystroke in the box does not draw the
// mic again.
import { memo, type MouseEvent, type ReactElement } from "react";
import { Loader2, Mic, MicOff, X } from "lucide-react";
import { toast } from "sonner";
import { useInboxStore } from "../../store/inboxStore";
import { ShortcutTooltip } from "../KeyboardShortcutsHelp";
import type { DictationControls } from "../../lib/dictation/useDictation";
import { openAiBlock } from "../../lib/dictation/teamBlock";

/** "dock": the session composer's row buttons (expand, stash). "bare": the
 *  comment and chat box, beside its small square send. */
export type DictateSize = "dock" | "bare";

const BASE = "transition-colors flex items-center justify-center shrink-0";
const QUIET = "text-sol-text-dim hover:text-sol-text hover:bg-sol-bg/50";

/** ✕: at the weight of the row's other secondary icons (stash, hand off,
 *  fork), so Send, or the bare box's send arrow, stays the strongest mark in
 *  the row, but with readable contrast (≥3:1) on the grayscale tablet rather
 *  than the row's 40% icon tint. */
const SECONDARY = "text-[var(--sol-text-dim)] hover:text-sol-text hover:bg-sol-bg/50";

const SIZES: Record<DictateSize, { button: string; icon: string }> = {
  dock: { button: "w-7 h-7 rounded-full", icon: "w-3.5 h-3.5" },
  bare: { button: "w-6 h-6 rounded-md", icon: "w-3.5 h-3.5" },
};

const dictationOn = (s: { currentUser?: unknown }) => (s.currentUser as { dictation_enabled?: boolean } | null | undefined)?.dictation_enabled === true;

export const DictateControls = memo(function DictateControls(props: { dictation: DictationControls; size?: DictateSize }) {
  const enabled = useInboxStore(dictationOn);
  // A recording outlives the switch going off mid-sentence: its ✕ stays.
  if (!enabled && !props.dictation.active) return null;
  return <DictateButtons {...props} />;
});

function DictateButtons({ dictation, size = "dock" }: { dictation: DictationControls; size?: DictateSize }) {
  const blocked = useInboxStore(openAiBlock);
  const sz = SIZES[size];
  // Keep the keyboard in the box: a press on these never takes focus from it.
  const keepFocus = (e: MouseEvent) => e.preventDefault();
  const tip = (button: ReactElement, label: string) => (
    <ShortcutTooltip label={label} side="top">
      {button}
    </ShortcutTooltip>
  );

  if (dictation.active) {
    return (
      <div className="relative flex items-center" data-dictation={dictation.state.phase}>
        {dictation.state.phase === "listening" && <span data-dictate-live role="img" aria-label="Microphone on" />}
        {tip(
          <button type="button" data-dictate-target onMouseDown={keepFocus} onClick={() => dictation.cancel()} className={`${BASE} ${sz.button} ${SECONDARY}`} aria-label="Cancel dictation">
            <X className={sz.icon} />
          </button>,
          "Cancel dictation",
        )}
        {/* A ring around ✕: after Send or Enter the box may already be full,
            so this is what says the last words are still coming. */}
        {dictation.state.phase === "finishing" && (
          <Loader2 strokeWidth={1.5} className="pointer-events-none absolute inset-0 m-auto h-6 w-6 animate-spin text-[var(--sol-text-dim)]" role="img" aria-label="Finishing dictation" />
        )}
      </div>
    );
  }

  // A failed start keeps its reason on the struck mic until the next press. A
  // recording that stopped by itself said why in its toast; the mic is plain again.
  const failed = blocked ? null : dictation.state.error;
  const reason = blocked ?? failed;
  if (blocked) {
    // Blocked: the struck mic (its mark without colour; dimmed alone it read as
    // the row's other quiet icons), still pressable, and a press says why (a
    // touch screen has no hover).
    // One toast however often it is pressed.
    const explain = () => toast.error(blocked, { id: "dictation-blocked", position: "top-center" });
    return (
      <div className="flex items-center" data-dictation="idle" data-dictation-blocked>
        {tip(
          <button type="button" data-dictate-target onMouseDown={keepFocus} onClick={explain} aria-disabled data-dictation-reason={blocked} className={`${BASE} text-sol-text-dim/40 cursor-not-allowed ${sz.button}`} aria-label={blocked}>
            <MicOff className={sz.icon} />
          </button>,
          blocked,
        )}
      </div>
    );
  }
  const MicGlyph = failed ? MicOff : Mic;
  const mic = (
    <button
      type="button"
      data-dictate-target
      onMouseDown={keepFocus}
      onClick={() => dictation.start()}
      data-dictation-reason={reason ?? undefined}
      className={`${BASE} ${sz.button} ${failed ? "text-sol-red hover:bg-sol-red/10" : QUIET}`}
      aria-label={failed ?? "Dictate"}
    >
      <MicGlyph className={sz.icon} />
    </button>
  );
  return (
    <div className="flex items-center" data-dictation="idle">
      {tip(mic, reason ?? "Dictate")}
    </div>
  );
}
