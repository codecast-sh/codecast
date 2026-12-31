import { useRef, useState, type ReactNode, type RefObject } from "react";
import { Button } from "../ui/button";
import { Loader2 } from "lucide-react";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { formatCallTime } from "@codecast/shared/entities";
import { KeyCap } from "../KeyCap";
import { AnchoredPanel } from "./AnchoredPanel";
import { RECORDING_SHARED_WORDS, STOP_RECORDING_ASK } from "../../lib/calls/roomRecordingEnd";
import "./recorder.css";
import { modernButton, modernPill } from "../ui/modernLook";

// THE RED MARK: a huddle is being recorded. One look on every call surface
// (the stage's header, the face row's card, a live room in the sidebar, the
// call page, the guest's own stage), so a person who has seen it once knows
// it everywhere: the breathing red dot the meeting recorder already wears,
// and "REC" beside it, with the time filmed when there is room for it.
//
// Red and REC mean one thing: the room is being filmed right now. A run that
// was stopped and is only being saved wears neither: a still, dim dot and
// "saving", so nobody reads a finished recording as one still running.
//
// And the way to end it, in the same file because it is the same on every
// surface: the mark is the Stop control wherever a person in the room sees
// it, and stopping is always asked once more (StopRecordingQuestion), since
// it ends the recording for everyone.
//
// Store free on purpose, like GuestTag: the guest's page draws the same mark
// from its own state and never loads the app's store. The hosts that do have
// the store read the room's state and hand it in.

export type RecordingMarkStatus = "starting" | "recording" | "stopping";

/** The words for a mark's tooltip and screen readers: what is happening, who
 *  started it, and that anyone in the room may end it. */
function recordingMarkTitle(status: RecordingMarkStatus, by?: string | null, shared = false): string {
  if (status === "stopping") return "Recording stopped. Saving the video";
  const who = by ? ` ${by} started it.` : "";
  const where = shared ? ` ${RECORDING_SHARED_WORDS}` : "";
  return `This call is being recorded.${who}${where} Anyone in the call can stop it`;
}

/** The color of a run that is only being saved: still and grey, never red.
 *  The mark's dot and the Record button's (while the last run saves) both
 *  wear it, so the saving look has one home. */
export const SAVING_DOT_COLOR = "bg-sol-text-dim";
const SAVING_DOT = `h-[7px] w-[7px] shrink-0 rounded-full ${SAVING_DOT_COLOR}`;

export function RecordingMark({
  status = "recording",
  startedAt,
  by,
  shared = false,
  size = "regular",
  className = "",
}: {
  status?: RecordingMarkStatus;
  /** The run's video will be on the call's public link: said in the tooltip. */
  shared?: boolean;
  /** Wall ms the room began to be filmed; the clock runs from it. Absent: no clock. */
  startedAt?: number | null;
  /** Whoever pressed Record, for the tooltip. */
  by?: string | null;
  /** `regular` reads "REC 12:34" on a pill ("starting" until the room is
   *  being filmed); `pill` is the same pill with no clock, for a surface that
   *  knows only that the room records (the guest's bar, the call page's
   *  header); `dot` is the dot and "REC" alone, for the tight places (a face
   *  row card, a list row). */
  size?: "regular" | "pill" | "dot";
  className?: string;
}) {
  const title = recordingMarkTitle(status, by, shared);
  const saving = status === "stopping";
  const dot = <span className={saving ? SAVING_DOT : "rec-pill-dot rec-pill-dot--sm"} aria-hidden="true" />;
  if (size === "dot") {
    return (
      <span
        className={`inline-flex shrink-0 items-center gap-1 font-mono text-meta font-semibold tracking-wide ${
          saving ? "text-sol-text-muted" : "text-sol-red"
        } ${className}`}
        title={title}
        aria-label={title}
        role="img"
      >
        {dot}
        {saving ? "saving" : "REC"}
      </span>
    );
  }
  if (saving) {
    return (
      <span
        className={`inline-flex shrink-0 items-center gap-1.5 rounded-md bg-sol-bg-alt/60 px-2 py-1 font-mono text-meta font-medium text-sol-text-muted ring-1 ring-inset ring-sol-border/40 ${className} ${modernPill({}, "modern:h-6 modern:ring-0 modern:font-mono")}`}
        title={title}
        aria-label={title}
        role="img"
      >
        {dot}
        Saving recording
      </span>
    );
  }
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-md bg-sol-red/[0.12] px-2 py-1 font-mono text-meta font-medium text-sol-red ring-1 ring-inset ring-sol-red/25 ${className} ${modernPill({ tone: "red" }, "modern:h-6 modern:ring-0 modern:font-mono")}`}
      title={title}
      aria-label={title}
      role="img"
    >
      {dot}
      <span className="font-semibold tracking-wide">REC</span>
      {size === "regular" &&
        (status === "starting" || !startedAt ? <span className="text-sol-red/80">starting</span> : <RecordingClock startedAt={startedAt} />)}
    </span>
  );
}

/** Time filmed so far, from the room's own time 0. Its own one-second clock,
 *  shared with every other one in the app, so only this span re-renders. */
function RecordingClock({ startedAt }: { startedAt: number }) {
  const now = useCoarseNow(1000);
  return <span className="tabular-nums">{formatCallTime(Math.max(0, now - startedAt))}</span>;
}

// ── Stopping, asked once more ────────────────────────────────────────────

// The question every Stop asks lives with the phone's words
// (lib/calls/roomRecordingEnd); re-exported for this file's importers.
export { STOP_RECORDING_ASK };

/** The type of the two questions about the room's recording (Record's
 *  first press, and Stop): one title size and one body size, so the two read
 *  as the same component side by side. */
export const QUESTION_TITLE = "font-mono text-[12.5px] text-sol-text";
export const QUESTION_BODY = "text-[12px] leading-relaxed";

/** The question and its two answers. `dense` is one line for a face row
 *  card: the question, Stop, Keep. Focus is the host's to place; Stop is
 *  never the default, so a stray Enter cannot end the room's recording.
 *  `escKeeps`: the host closes the question on Esc (RecordingQuestionBox),
 *  so Keep shows the key. */
export function StopRecordingQuestion({
  onStop,
  onKeep,
  busy = false,
  error = null,
  dense = false,
  escKeeps = false,
}: {
  onStop: () => void;
  onKeep: () => void;
  busy?: boolean;
  error?: string | null;
  dense?: boolean;
  escKeeps?: boolean;
}) {
  const stop = (
    <Button type="button" variant="red" size="xs" onClick={onStop} disabled={busy} className="shrink-0 font-mono">
      {busy && <Loader2 className="animate-spin motion-reduce:animate-none" />}
      {dense ? "Stop" : STOP_RECORDING_ASK.stop}
    </Button>
  );
  const keep = (
    <button
      type="button"
      onClick={onKeep}
      className={`flex shrink-0 items-center gap-1.5 rounded-md font-mono text-sol-text-muted transition-colors hover:bg-sol-text-muted/10 hover:text-sol-text ${
        dense ? "px-1.5 py-0.5 text-meta" : "px-2.5 py-1.5 text-meta"
      } ${modernButton({ variant: "ghost", size: dense ? "xs" : "sm" }, "modern:font-sans")}`}
    >
      {dense ? "Keep" : STOP_RECORDING_ASK.keep}
      {!dense && escKeeps && <KeyCap size="xs">Esc</KeyCap>}
    </button>
  );
  if (dense) {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 font-mono text-meta text-sol-text-secondary" role="group" aria-label={STOP_RECORDING_ASK.title}>
        <span className="whitespace-nowrap" title={`${STOP_RECORDING_ASK.title} ${STOP_RECORDING_ASK.body}`}>
          Stop for everyone?
        </span>
        {stop}
        {keep}
      </span>
    );
  }
  return (
    <>
      <div className={`flex items-center gap-2 ${QUESTION_TITLE}`}>
        <span className="h-2 w-2 shrink-0 rounded-full bg-sol-red" aria-hidden="true" />
        {STOP_RECORDING_ASK.title}
      </div>
      <p className={`mt-2 ${QUESTION_BODY} text-sol-text-muted`}>Anyone in the call can stop it. {STOP_RECORDING_ASK.body}</p>
      {error && <p className={`mt-1.5 ${QUESTION_BODY} text-sol-orange`}>{error}</p>}
      <div className="mt-3.5 flex items-center justify-end gap-2">
        {keep}
        {stop}
      </div>
    </>
  );
}

/** Where a question opens from its control: under it with their right edges
 *  level (`below`) or their left edges (`below-start`), or over it and
 *  centred (`above`, for a control bar at the bottom). */
const QUESTION_PLACES = {
  below: { side: "bottom", align: "end", sideOffset: 8 },
  "below-start": { side: "bottom", align: "start", sideOffset: 8 },
  above: { side: "top", align: "center", sideOffset: 12 },
} as const;

export type QuestionPlace = keyof typeof QUESTION_PLACES;

/**
 * The box both questions about the room's recording open in (Record's first
 * press, RoomRecording's RecordConfirm, and Stop): one width, one look, in the
 * panel every call control opens (AnchoredPanel), at `place`. On a phone it is
 * as wide as the screen less its margins, so holding it inside the window pins
 * it to both sides wherever its control sits.
 *
 * Focus lands on the box, so a stray Space answers nothing. `onEnter` makes
 * Enter on the box itself an answer, for a question whose deliberate second
 * step is its default (Record); without it Enter does nothing, so Stop is
 * never a stray Enter. A held Enter (the press that opened it, repeating) is
 * not an answer.
 */
export function RecordingQuestionBox({
  label,
  place,
  insideRef,
  onClose,
  onEnter,
  children,
}: {
  /** The question, for screen readers. */
  label: string;
  place: QuestionPlace;
  /** The control the question opens from. */
  insideRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onEnter?: () => void;
  children: ReactNode;
}) {
  return (
    <AnchoredPanel
      open
      onClose={onClose}
      anchorRef={insideRef}
      label={label}
      {...QUESTION_PLACES[place]}
      collisionPadding={12}
      onKeyDown={(e) => {
        if (onEnter && e.key === "Enter" && !e.repeat && e.target === e.currentTarget) {
          e.preventDefault();
          e.stopPropagation();
          onEnter();
        }
      }}
      className="w-[300px] p-3.5 max-sm:w-[calc(100vw-24px)]"
    >
      {children}
    </AnchoredPanel>
  );
}

/**
 * A control that stops the room's recording: whatever it draws (the mark, a
 * round button), a press opens the question beside it and the second press
 * stops the recording for everyone. The question closes on Esc, a press
 * outside, or Keep. `onStop` may reject with why (a guest's stop is a request
 * with an answer); the reason shows in the question and it stays open.
 *
 * `asking` and `onAsk` let a host open the question from elsewhere (the
 * guest's notice has its own "Stop recording").
 */
export function RecordingStopControl({
  onStop,
  children,
  asking: askingProp,
  onAsk,
  place = "below",
  label = "This call is being recorded. Stop recording",
  title,
  disabled = false,
  buttonClassName = "flex items-center rounded-md transition-opacity hover:opacity-80",
  className = "",
  describe = (err) => (err instanceof Error && err.message ? err.message : "Could not stop the recording"),
}: {
  onStop: () => Promise<unknown> | void;
  children: ReactNode;
  asking?: boolean;
  onAsk?: (asking: boolean) => void;
  place?: QuestionPlace;
  label?: string;
  title?: string;
  disabled?: boolean;
  buttonClassName?: string;
  className?: string;
  /** A rejected stop as the sentence the question shows. */
  describe?: (err: unknown) => string;
}) {
  const [own, setOwn] = useState(false);
  const asking = askingProp ?? own;
  const setAsking = onAsk ?? setOwn;
  const rootRef = useRef<HTMLSpanElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useWatchEffect(() => {
    if (!asking) setError(null);
  }, [asking]);
  const stop = () => {
    setError(null);
    const done = onStop();
    if (!done) return setAsking(false);
    setBusy(true);
    void done
      .then(() => setAsking(false))
      .catch((err) => setError(describe(err)))
      .finally(() => setBusy(false));
  };
  return (
    <span ref={rootRef} className={`relative shrink-0 ${className}`}>
      <button
        type="button"
        onClick={() => setAsking(!asking)}
        disabled={disabled}
        className={buttonClassName}
        aria-expanded={asking}
        aria-label={label}
        title={title}
      >
        {children}
      </button>
      {asking && (
        // On the question, not on Stop, and no onEnter: ending the room's
        // recording is a deliberate press, never a stray Enter or Space.
        <RecordingQuestionBox label={STOP_RECORDING_ASK.title} place={place} insideRef={rootRef} onClose={() => setAsking(false)}>
          <StopRecordingQuestion onStop={stop} onKeep={() => setAsking(false)} busy={busy} error={error} escKeeps />
        </RecordingQuestionBox>
      )}
    </span>
  );
}
