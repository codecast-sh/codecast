import { forwardRef, isValidElement, type FormEventHandler, type ReactElement, type ReactNode, type Ref, type TextareaHTMLAttributes } from "react";
import { ListEnd } from "lucide-react";
import { ComposerFade } from "./ComposerFade";
import { composerColumn, FIELD_SIZING_STYLE } from "./composerLayout";

/**
 * The composer as markup: the sticky frame, the status line, and the bordered
 * field. MessageInput owns every behaviour (drafts, send, autocomplete,
 * uploads) and fills the slots; the marketing hero fills them with a fixture
 * draft. Slots render in document order.
 */
export function ComposerShell({
  rootRef,
  inline = false,
  bare = false,
  hero = false,
  expanded = false,
  lightboxOpen = false,
  composeMode = false,
  selectionActive = false,
  onSubmit,
  before,
  meta,
  state,
  metaEnd,
  between,
  tab,
  fieldTop,
  children,
  foot,
  after,
}: {
  rootRef?: Ref<HTMLDivElement>;
  /** Sits in another surface: no sticky frame, fade or column padding. */
  inline?: boolean;
  /** The comment-style box: no status line, no border. */
  bare?: boolean;
  /** The new-session page's centred card: not pinned to the bottom, no fade,
   *  and the foot sits inside the border under a taller field. */
  hero?: boolean;
  /** The conversation's full column instead of the resting pill. */
  expanded?: boolean;
  /** An attached image is previewed over the page; the chrome steps back. */
  lightboxOpen?: boolean;
  /** The rich editor is open in place of the textarea. */
  composeMode?: boolean;
  /** A message is being rewritten, so the field wears the cyan ring. */
  selectionActive?: boolean;
  onSubmit?: FormEventHandler<HTMLFormElement>;
  /** Above the status line (banners, the compaction card). */
  before?: ReactNode;
  /** The status line's left side: what the session is doing now. */
  meta?: ReactNode;
  /** The pinned state, on the status line: it takes the line while `meta` has
   *  nothing live to say, and shrinks to a pin while it does. */
  state?: ReactNode;
  /** The status line's right side (the permission mode dot). */
  metaEnd?: ReactNode;
  /** Between the status line and the field (the session's goal, menus). */
  between?: ReactNode;
  /** First of the status row's controls: the branch map's button. */
  tab?: ReactNode;
  /** Inside the field, above the text row (queue, images, review quotes). */
  fieldTop?: ReactNode;
  /** The text row: usually a ComposerTextRow. */
  children: ReactNode;
  /** A toolbar row under the field, usually a ComposerFoot. Inside the form,
   *  so a send button placed there still submits. */
  foot?: ReactNode;
  /** After the frame (the image lightbox portal). */
  after?: ReactNode;
}) {
  const { colClass } = composerColumn({ inline, expanded });
  // Which composer this is, for the Modern style's layout (app/globals.css
  // "MODERN · COMPOSER"): only the conversation's docked one changes shape.
  const variant = bare ? "bare" : inline ? "inline" : hero ? "hero" : "dock";
  // Resting words ("Ready", "Session idle") are marked data-quiet where they are written.
  const live = !!meta && typeof meta !== "string" && !(isValidElement<{ "data-quiet"?: boolean }>(meta) && meta.props["data-quiet"]);
  return (
    // The z-index lifts the composer over an opened picture's backdrop only on
    // a positioned box: the docked composer is sticky, and the hero and inline
    // ones take `relative` while a picture is open, or the backdrop dims them.
    <div ref={rootRef} data-sv-composer className={`shrink-0 pointer-events-none ${inline || hero ? (lightboxOpen ? "relative" : "") : "sticky bottom-0"} ${lightboxOpen ? "z-[10002]" : "z-10"}`}>
      {!lightboxOpen && !inline && !hero && <ComposerFade />}
      <div data-cc-composer-frame={variant} className={`${inline || hero ? "" : bare ? "pb-4" : "pb-3"} pointer-events-auto ${!lightboxOpen && !inline && !hero ? "bg-sol-bg" : ""}`}>
        <div data-cc-composer-stack={variant} className="relative">
          {before}
          {/* The composer's status line: always one row tall, so focusing the
              box or the agent changing state never shifts the composer. The
              left side carries the live status (or nothing); the right side
              is the send-options "?" and the permission mode dot. */}
          {!bare && (
            <div data-cc-composer-meta data-cc-status-live={live ? "" : undefined} className={`mx-auto mb-1 min-h-[18px] flex justify-between items-center ${colClass} ${lightboxOpen ? "hidden" : ""}`}>
              {state}
              <p className="text-meta text-sol-text-muted pl-1">
                {meta}
              </p>
              <div data-cc-composer-controls className="order-2 flex items-center gap-2">
                {tab}
                {metaEnd}
              </div>
            </div>
          )}
          {between}
          <form onSubmit={onSubmit} className={bare ? "w-full" : `mx-auto ${colClass}`}>
            <div data-composer-field={composeMode ? "" : undefined} data-cc-composer-box={variant} className={`flex flex-col ${bare ? "" : "border"} transition-colors duration-150 ${bare ? "px-2.5 py-0.5 rounded-lg bg-sol-text/[0.04] focus-within:bg-sol-text/[0.07]" : inline ? "border px-3 py-1.5 rounded-xl bg-sol-bg-alt" : hero ? "border px-4 pt-3 pb-1 rounded-2xl shadow-lg bg-sol-bg-alt focus-within:border-sol-cyan/50 [&_textarea]:min-h-[4.5rem]" : `border px-4 py-2 shadow-lg bg-sol-bg-alt ${expanded ? "rounded-2xl" : "rounded-full"}`} ${composeMode ? "min-h-[min(40vh,var(--composer-max-h,40vh))] max-h-[var(--composer-max-h,45vh)]" : ""} ${selectionActive ? "border-sol-cyan/40 ring-1 ring-sol-cyan/20" : composeMode ? "border-sol-cyan/20" : bare ? "" : hero ? "border-sol-border/60" : "border-sol-border"}`}>
              {fieldTop}
              {children}
              {hero && foot}
            </div>
            {!hero && foot}
          </form>
        </div>
      </div>
      {after}
    </div>
  );
}

/**
 * The resting text row: the textarea (and anything sharing its grid cell,
 * like the ghost suggestion) on the left, the send cluster on the right.
 * `tucked` drops the cluster onto its own line when the row is too narrow.
 */
export function ComposerTextRow({
  rowRef,
  sendRef,
  tucked = false,
  actions,
  send,
  children,
}: {
  rowRef?: Ref<HTMLDivElement>;
  sendRef?: Ref<HTMLDivElement>;
  tucked?: boolean;
  /** Buttons before send (expand, stash, hand off, fork). */
  actions?: ReactNode;
  /** Usually a ComposerSendButton. Absent when a ComposerFoot carries it. */
  send?: ReactNode;
  /** A ComposerTextarea, plus anything that overlays it in the same cell. */
  children: ReactNode;
}) {
  return (
    <div ref={rowRef} className="flex flex-wrap items-end gap-x-2 gap-y-1">
      {/* One grid cell for the textarea and the ghost suggestion: the
          cell takes the taller of the two, so a wrapped suggestion
          grows the box and the textarea stretches to cover it. The 12rem
          basis is the narrowest the field may get beside the cluster: below
          it the cluster wraps under, whatever the fit measurement said. */}
      <div className="grid flex-[1_1_12rem] min-w-0">
        {children}
      </div>
      {(actions || send) && (
        <div ref={sendRef} data-cc-composer-send className={`shrink-0 ml-auto flex items-center gap-1 ${tucked ? "basis-full justify-end" : ""}`}>
          {actions}
          {send}
        </div>
      )}
    </div>
  );
}

/**
 * The toolbar row under a framed composer (team chat, a thread, the palette):
 * the surface's own controls on the left, the send cluster pinned right, all
 * on one centre line.
 */
export function ComposerFoot({ start, end }: { start?: ReactNode; end: ReactNode }) {
  return (
    <div className="flex items-center gap-1.5 min-h-[36px] pt-0.5 pb-1.5">
      <div className="flex flex-1 min-w-0 items-center gap-1.5">{start}</div>
      <div className="shrink-0 flex items-center gap-1">{end}</div>
    </div>
  );
}

/**
 * The autosizing composer textarea. `dim` greys the text while a rewrite
 * still holds the original message unedited.
 *
 * The one-line min-height is load-bearing. Deleting a whole draft makes Chrome
 * lay the empty field-sizing box out at zero lines for an instant, before the
 * placeholder line comes back; the transcript above grows by that line, clamps
 * its scrollTop, and is left a line above the bottom when the box regrows.
 */
export const ComposerTextarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement> & { dim?: boolean }>(
  function ComposerTextarea({ dim = false, ...props }, ref) {
    return (
      <textarea
        ref={ref}
        {...props}
        rows={1}
        style={FIELD_SIZING_STYLE}
        className={`block w-full [grid-area:1/1] bg-transparent text-sm placeholder:text-sol-text-dim focus:outline-none disabled:opacity-50 resize-none overflow-y-auto min-h-[calc(1lh+0.5rem)] max-h-[var(--composer-max-h,45vh)] leading-relaxed py-1 ${dim ? "text-sol-text-dim italic" : "text-sol-text"}`}
      />
    );
  },
);

/**
 * Send. Tinted cyan when the send is carried entirely by attached quotes, to
 * match their tray; the bare box uses a small square button. With a `label`
 * ("Send and apply 3", from batchSendWords) the button is a violet pill that
 * says what the send does; the bare box ignores it. While a turn runs and
 * there is text, `stopAndSend` joins a Stop square to the disc's left: the
 * square stops the turn and then sends, the arrow sends into the running turn
 * now, and `queueSend` puts a third choice between them that holds the text
 * for the end of the turn.
 * `tip` puts the surface's tooltip on each button; a disabled button is wrapped
 * in a span first, since a disabled button gets no pointer events.
 */
export function ComposerSendButton({
  canSubmit,
  bare = false,
  quotesOnly = false,
  title,
  label,
  stop,
  stopAndSend,
  queueSend,
  tip,
}: {
  canSubmit: boolean;
  bare?: boolean;
  quotesOnly?: boolean;
  /** Why Send is held, as its tooltip. A held button still submits, so the
   *  composer can show the reason where it was pressed. */
  title?: string;
  /** The words on the button when the send applies answers. */
  label?: string;
  /** While a turn runs and there is nothing to send, the disc is a Stop
   *  square: its words (the mode's stopWorking) and what it does. */
  stop?: { label: string; onStop: () => void; accel?: string };
  /** Stop the running turn, then send. `wrap` puts a tooltip on the square. */
  stopAndSend?: { onStopAndSend: () => void; wrap?: (square: ReactElement) => ReactNode };
  /** Hold the text for the end of the running turn. `wrap` puts a tooltip on it. */
  queueSend?: { onQueue: () => void; wrap?: (button: ReactElement) => ReactNode };
  /** Wraps a button in a tooltip with its words and, when it can act, its key. */
  tip?: (button: ReactElement, label: string, accel?: string) => ReactNode;
}) {
  const tipped = (button: ReactElement, words: string, accel?: string, enabled = true) =>
    tip ? tip(enabled ? button : <span className="inline-flex">{button}</span>, words, enabled ? accel : undefined) : button;
  const sendWords = title ?? "Send";
  // Held for a reason (`title`), the button still takes the press, so the
  // form's submit can say why at the composer; it only reads as disabled.
  const inert = !canSubmit && !title;
  if (stop && !bare) {
    return tipped(
      <button
        type="button"
        onClick={stop.onStop}
        className="w-8 h-8 rounded-full transition-colors flex items-center justify-center border border-sol-border bg-sol-bg-alt text-sol-text hover:bg-sol-bg-highlight"
        aria-label={stop.label}
        data-cc-send=""
        data-cc-stop=""
      >
        <span aria-hidden className="h-2.5 w-2.5 rounded-[2px] bg-current" />
      </button>,
      stop.label,
      stop.accel,
    );
  }
  if (stopAndSend && !bare && !label) {
    const square = (
      <button
        type="button"
        onClick={stopAndSend.onStopAndSend}
        className="h-full pl-3 pr-2 flex items-center justify-center text-sol-text-muted transition-colors hover:text-sol-red hover:bg-sol-red/15"
        aria-label="Stop and send"
        data-cc-stop-send=""
      >
        <span aria-hidden className="h-2.5 w-2.5 rounded-[2px] bg-current" />
      </button>
    );
    return (
      <div className="h-8 rounded-full border border-sol-blue/50 bg-sol-blue/20 flex items-stretch overflow-hidden">
        {stopAndSend.wrap ? stopAndSend.wrap(square) : square}
        <span aria-hidden className="w-px my-2 bg-sol-blue/30" />
        {queueSend && (() => {
          const button = (
            <button
              type="button"
              onClick={queueSend.onQueue}
              className="h-full px-2 flex items-center justify-center text-sol-text-muted transition-colors hover:text-sol-blue hover:bg-sol-blue/30"
              aria-label="Send when this turn ends"
              data-cc-queue-send=""
            >
              <ListEnd className="w-4 h-4" aria-hidden />
            </button>
          );
          return <>{queueSend.wrap ? queueSend.wrap(button) : button}<span aria-hidden className="w-px my-2 bg-sol-blue/30" /></>;
        })()}
        {tipped(<button
          type="submit"
          disabled={inert}
          aria-disabled={!canSubmit || undefined}
          className={`h-full pl-2 pr-2.5 flex items-center justify-center text-sol-blue transition-colors ${canSubmit ? "hover:bg-sol-blue/30" : "opacity-40 cursor-not-allowed"}`}
          aria-label={queueSend ? "Send now" : "Send"}
          data-cc-send=""
        >
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 19V5M5 12l7-7 7 7" />
          </svg>
        </button>, queueSend && !title ? "Send now" : sendWords, "enter", canSubmit)}
      </div>
    );
  }
  if (label && !bare) {
    return tipped(
      <button
        type="submit"
        disabled={inert}
        aria-disabled={!canSubmit || undefined}
        className={`h-8 rounded-full px-3 text-[12.5px] font-semibold whitespace-nowrap inline-flex items-center gap-1.5 transition-opacity bg-[var(--sol-violet)] text-[var(--sol-bg)] ${canSubmit ? "hover:opacity-90" : "opacity-[0.45] cursor-not-allowed"}`}
        aria-label={label}
        data-cc-send=""
        data-cc-send-label={label}
      >
        {label}
        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 19V5M5 12l7-7 7 7" />
        </svg>
      </button>,
      title ?? label,
      "enter",
      canSubmit,
    );
  }
  const className = bare
    ? `w-6 h-6 rounded-md transition-colors flex items-center justify-center ${
        !canSubmit ? "text-sol-text-dim/30 cursor-not-allowed" : "text-sol-cyan hover:bg-sol-cyan/10"
      }`
    : `w-8 h-8 rounded-full transition-colors flex items-center justify-center border modern:border-transparent modern:bg-sol-cyan modern:text-sol-bg ${
        !canSubmit
          ? "border-sol-border/30 text-sol-text-dim/25 cursor-not-allowed modern:opacity-35"
          : quotesOnly
            ? "border-sol-cyan/50 bg-sol-cyan/20 text-sol-cyan hover:bg-sol-cyan/30 hover:border-sol-cyan modern:hover:bg-sol-cyan modern:hover:text-sol-bg modern:hover:opacity-90"
            : "border-sol-blue/50 bg-sol-blue/20 text-sol-blue hover:bg-sol-blue/30 hover:border-sol-blue hover:text-sol-blue modern:hover:bg-sol-cyan modern:hover:text-sol-bg modern:hover:opacity-90"
      }`;
  return tipped(
    <button
      type="submit"
      disabled={inert}
      aria-disabled={!canSubmit || undefined}
      className={className}
      aria-label="Send"
      data-cc-send={bare ? undefined : ""}
    >
      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 19V5M5 12l7-7 7 7" />
      </svg>
    </button>,
    sendWords,
    "enter",
    canSubmit,
  );
}
