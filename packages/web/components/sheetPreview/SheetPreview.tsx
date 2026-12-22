// A spreadsheet file (xlsx, csv, tsv) read on this device and shown as a grid,
// wherever the app already previews an image, a PDF or text. Loaded lazily by
// every caller (see loadSheetPreview): the reader, the worker and the grid are
// their own chunks and the main bundle carries none of them.
import "./sheetPreview.css";
import { useState, type ReactNode } from "react";
import { useT } from "../../hooks/useI18n";
import { SHEET_PREVIEW_MAX_COLS } from "./limits";
import { failureText } from "./kind";
import { SheetPreviewGrid } from "./SheetPreviewGrid";
import { useSheetPreview } from "./useSheetPreview";
import type { SheetPreviewFailure } from "./parse";

export type SheetPreviewProps = {
  /** Where the bytes come from; null while the caller has none yet. */
  url: string | null;
  name: string;
  /** What the caller already knows of the file's size, so one past the cap is refused unfetched. */
  size?: number;
  /** The grid's height; a number is px. */
  height?: number | string;
  /** Beside any note about what is not drawn, and with a failure: Download. */
  actions?: ReactNode;
  /** Draws a failure in the caller's own style; the default is one line with `actions`. */
  failure?: (f: { failure: SheetPreviewFailure; message: string; retry: () => void }) => ReactNode;
};

export function SheetPreview({ url, name, size, height = 448, actions, failure }: SheetPreviewProps) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const [picked, setPicked] = useState(0);
  const state = useSheetPreview(url, name, size, attempt);

  if (state.status === "loading") {
    return (
      <div className="px-3 py-2 text-xs text-sol-text-dim" style={{ minHeight: 40 }} role="status">
        {t("Loading…")}
      </div>
    );
  }
  if (state.status === "failed") {
    const message = failureText(t, state.failure.code);
    if (failure) return <>{failure({ failure: state.failure, message, retry: () => setAttempt((n) => n + 1) })}</>;
    return (
      <div className="flex items-center gap-3 px-3 py-2 text-xs text-sol-text-dim" role="status">
        <span className="min-w-0 flex-1">{message}</span>
        {actions}
      </div>
    );
  }

  const { tabs } = state.data;
  const tab = tabs[Math.min(picked, tabs.length - 1)];
  const note = [
    tab.totalRows > tab.rows.length ? t("Showing {shown} of {total} rows", { shown: tab.rows.length.toLocaleString(), total: tab.totalRows.toLocaleString() }) : "",
    tab.totalCols > SHEET_PREVIEW_MAX_COLS ? t("Showing {shown} of {total} columns", { shown: SHEET_PREVIEW_MAX_COLS, total: tab.totalCols.toLocaleString() }) : "",
  ].filter(Boolean).join(" · ");

  return (
    <div className="sheet-preview flex min-h-0 flex-col" data-sheet-preview>
      {tab.rows.length === 0 ? (
        <div className="px-3 py-6 text-center text-xs text-sol-text-dim">{t("Empty sheet")}</div>
      ) : (
        <SheetPreviewGrid tab={tab} height={height} />
      )}
      {tabs.length > 1 && (
        <div className="sheet-preview-tabs" role="tablist">
          {tabs.map((x, i) => (
            <button key={i} type="button" role="tab" aria-selected={x === tab} onClick={() => setPicked(i)}>
              {x.name}
            </button>
          ))}
        </div>
      )}
      {note && (
        <div className="flex items-center gap-3 border-t border-sol-border px-3 py-1.5 text-meta text-sol-text-dim">
          <span className="min-w-0 flex-1 tabular-nums">{note}</span>
          {actions}
        </div>
      )}
    </div>
  );
}

export default SheetPreview;
