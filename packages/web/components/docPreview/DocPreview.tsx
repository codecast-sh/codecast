// A Word document (.docx) read on this device and shown as a page, wherever the
// app already previews an image, a PDF, text or a spreadsheet. Loaded lazily by
// every caller (see LazyDocPreview): the reader, the worker and the page are
// their own chunks and the main bundle carries none of them.
import "./docPreview.css";
import { useState, type ReactNode } from "react";
import { useLocale, useT } from "../../hooks/useI18n";
import { ErrorBoundary } from "../ErrorBoundary";
import { PreviewFailed, PreviewLoading } from "../filePreview/PreviewStates";
import type { PreviewFailure } from "../filePreview/failure";
import { DocBody } from "./DocBlocks";
import { leftText } from "./leftText";
import { useDocPreview } from "./useDocPreview";

export type DocPreviewProps = {
  /** Where the bytes come from; null while the caller has none yet. */
  url: string | null;
  name: string;
  /** What the caller already knows of the file's size, so one past the cap is refused unfetched. */
  size?: number;
  /** The page's greatest height; a number is px. */
  height?: number | string;
  /** Beside any note about what is not drawn, and with a failure: Download. */
  actions?: ReactNode;
  /** Draws a failure in the caller's own style; the default is one line with Retry, when that can help, and `actions`. */
  failure?: (f: { failure: PreviewFailure; message: string }) => ReactNode;
};

export function DocPreview({ url, name, size, height = 448, actions, failure }: DocPreviewProps) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const locale = useLocale();
  const state = useDocPreview(url, name, size, attempt);
  if (state.status === "loading") return <PreviewLoading />;
  /** A failed read, in the caller's own style or as one line with the ways past it. */
  const failed = (f: PreviewFailure) => <PreviewFailed failure={f} noun="document" actions={actions} custom={failure} onRetry={() => setAttempt((n) => n + 1)} />;
  if (state.status === "failed") return failed(state.failure);

  const { blocks, notes, images, cut, left } = state.data;
  // A document cut before its first whole block is not an empty one: it says it was cut, with Download beside it.
  if (!blocks.length && !notes.length && !cut && !left.length) return <div className="px-3 py-6 text-center text-xs text-sol-text-dim">{t("Empty document")}</div>;
  return (
    <div className="doc-preview flex min-h-0 flex-col" data-doc-preview>
      {/* A file the page cannot draw (whatever it holds) takes down this card and nothing around it. */}
      <ErrorBoundary name="DocPreview" level="inline" silent fallback={() => failed({ message: "This file couldn't be read", code: "invalid" })}>
        {/* The frame takes the keyboard, so the page can be scrolled without a mouse. */}
        <div className="doc-preview-scroll" tabIndex={0} role="region" aria-label={t("Document")} style={{ maxHeight: height }}>
          <article className="doc-preview-page">
            <DocBody blocks={blocks} notes={notes} images={images} />
          </article>
        </div>
      </ErrorBoundary>
      {/* What is left out is said once, beside Download; a document that was cut says so first, and the one line carries both when both are true. */}
      {(cut || left.length > 0) && (
        <div className="flex items-center gap-3 border-t border-sol-border px-3 py-1.5 text-meta text-sol-text-dim">
          <span className="min-w-0 flex-1">
            {cut && <span data-doc-cut>{t("Showing the first part of this document")}</span>}
            {cut && left.length > 0 && " "}
            {left.length > 0 && <span data-doc-left>{leftText(left, t, locale)}</span>}
          </span>
          {actions}
        </div>
      )}
    </div>
  );
}

export default DocPreview;
