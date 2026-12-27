// A PowerPoint presentation (.pptx) read on this device and shown as slides, wherever the app already previews
// an image, a PDF, text, a spreadsheet or a Word document. Loaded lazily by every caller (see LazyDeckPreview):
// the reader, the worker and the page are their own chunks and the main bundle carries none of them.
import "./deckPreview.css";
import { useRef, useState, type ReactNode } from "react";
import { useLocale, useT } from "../../hooks/useI18n";
import { ErrorBoundary } from "../ErrorBoundary";
import { PreviewFailed, PreviewLoading } from "../filePreview/PreviewStates";
import type { PreviewFailure } from "../filePreview/failure";
import { leftText } from "../docPreview/leftText";
import { DeckSlides } from "./DeckSlides";
import { useDeckPreview } from "./useDeckPreview";

export type DeckPreviewProps = {
  /** Where the bytes come from; null while the caller has none yet. */
  url: string | null;
  name: string;
  /** What the caller already knows of the file's size, so one past the cap is refused unfetched. */
  size?: number;
  /** The scroll area's greatest height; a number is px. */
  height?: number | string;
  /** Beside any note about what is not drawn, and with a failure: Download. */
  actions?: ReactNode;
  /** Draws a failure in the caller's own style; the default is one line with Retry, when that can help, and `actions`. */
  failure?: (f: { failure: PreviewFailure; message: string }) => ReactNode;
};

export function DeckPreview({ url, name, size, height = 448, actions, failure }: DeckPreviewProps) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  const locale = useLocale();
  const state = useDeckPreview(url, name, size, attempt);
  if (state.status === "loading") return <PreviewLoading />;
  /** A failed read, in the caller's own style or as one line with the ways past it. */
  const failed = (f: PreviewFailure) => <PreviewFailed failure={f} noun="presentation" actions={actions} custom={failure} onRetry={() => setAttempt((n) => n + 1)} />;
  if (state.status === "failed") return failed(state.failure);

  const { slides, cut, stopped, left, simpler } = state.data;
  // A deck cut before its first whole slide is not an empty one: it says it was cut, with Download beside it.
  if (!slides.length && !cut && !left.length) return <div className="px-3 py-6 text-center text-xs text-sol-text-dim">{t("Empty presentation")}</div>;
  return (
    <div className="deck-preview flex min-h-0 flex-col" data-deck-preview>
      {/* A file the page cannot draw (whatever it holds) takes down this card and nothing around it. */}
      <ErrorBoundary name="DeckPreview" level="inline" silent fallback={() => failed({ message: "This file couldn't be read", code: "invalid" })}>
        {/* The frame takes the keyboard, so the slides can be scrolled without a mouse. */}
        <div className="deck-preview-scroll" ref={scroll} tabIndex={0} role="region" aria-label={t("Presentation")} style={{ maxHeight: height }}>
          <DeckSlides data={state.data} scroll={scroll} />
        </div>
      </ErrorBoundary>
      {/* What is left out is said once, beside Download; a deck that was cut says so first, and the one line carries both when both are true. */}
      {(cut || left.length > 0 || simpler) && (
        <div className="flex items-center gap-3 border-t border-sol-border px-3 py-1.5 text-meta text-sol-text-dim">
          <span className="min-w-0 flex-1">
            {cut && <span data-deck-cut>{stopped ? t("Showing the first part of this presentation") : t("Some of this presentation is not shown")}</span>}
            {cut && left.length > 0 && " \u00b7 "}
            {left.length > 0 && <span data-deck-left>{leftText(left, t, locale)}</span>}
            {(cut || left.length > 0) && simpler && " \u00b7 "}
            {simpler && <span data-deck-simpler>{t("Some shapes are drawn in a simpler form")}</span>}
          </span>
          {actions}
        </div>
      )}
    </div>
  );
}

export default DeckPreview;
