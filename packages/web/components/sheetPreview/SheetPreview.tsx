// A spreadsheet file (xlsx, csv, tsv) read on this device and shown as a grid,
// wherever the app already previews an image, a PDF or text. Loaded lazily by
// every caller (see loadSheetPreview): the reader, the worker and the grid are
// their own chunks and the main bundle carries none of them.
import "./sheetPreview.css";
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useT } from "../../hooks/useI18n";
import { ErrorBoundary } from "../ErrorBoundary";
import { SHEET_PREVIEW_MAX_COLS } from "./limits";
import { buttonVariants } from "../ui/button";
import { canRetry, failureText } from "./kind";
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
  /** Draws a failure in the caller's own style; the default is one line with Retry, when that can help, and `actions`. */
  failure?: (f: { failure: SheetPreviewFailure; message: string }) => ReactNode;
};

export function SheetPreview({ url, name, size, height = 448, actions, failure }: SheetPreviewProps) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const [picked, setPicked] = useState(0);
  const state = useSheetPreview(url, name, size, attempt);
  const tabList = useRef<HTMLDivElement | null>(null);

  if (state.status === "loading") {
    return (
      <div className="px-3 py-2 text-xs text-sol-text-dim" style={{ minHeight: 40 }} role="status">
        {t("Loading…")}
      </div>
    );
  }
  /** A failed read, in the caller's own style or as one line with the ways past it. */
  const failed = (f: SheetPreviewFailure) => {
    const message = failureText(t, f);
    if (failure) return <>{failure({ failure: f, message })}</>;
    return (
      <div className="flex items-center gap-3 px-3 py-2 text-xs text-sol-text-dim" role="status">
        <span className="min-w-0 flex-1">{message}</span>
        {canRetry(f) && (
          <button type="button" className={buttonVariants({ variant: "outline", size: "xs" })} onClick={() => setAttempt((n) => n + 1)}>
            {t("Retry")}
          </button>
        )}
        {actions}
      </div>
    );
  };
  if (state.status === "failed") return failed(state.failure);

  const count = state.data.tabs.length;
  // Left and Right move between sheets, Home and End go to the ends; the picked tab is the one a Tab key reaches.
  const onTabKey = (e: KeyboardEvent) => {
    const to = e.key === "ArrowRight" ? picked + 1 : e.key === "ArrowLeft" ? picked - 1 : e.key === "Home" ? 0 : e.key === "End" ? count - 1 : null;
    if (to === null) return;
    e.preventDefault();
    const next = Math.min(count - 1, Math.max(0, to));
    setPicked(next);
    (tabList.current?.children[next] as HTMLElement | undefined)?.focus();
  };
  const { tabs, omittedSheets } = state.data;
  const at = Math.min(picked, tabs.length - 1);
  const tab = tabs[at];
  // The columns the grid draws are as wide as its widest row; the file may hold more past the cap.
  const drawnCols = tab.rows.reduce((n, r) => Math.max(n, r?.length ?? 0), 0);
  const empty = tab.rows.length === 0 && tab.totalRows === 0;
  const uncalculated = tab.uncalculated ? t("{count, plural, one {# formula has no saved result} other {# formulas have no saved results}}", { count: tab.uncalculated }) : "";
  const note = [
    empty ? "" : uncalculated,
    omittedSheets > 0 ? t("{count, plural, one {# more sheet not shown} other {# more sheets not shown}}", { count: omittedSheets }) : "",
    tab.totalRows > tab.rows.length ? t("Showing {shown} of {total} rows", { shown: tab.rows.length.toLocaleString(), total: tab.totalRows.toLocaleString() }) : "",
    tab.totalCols > SHEET_PREVIEW_MAX_COLS ? t("Showing {shown} of {total} columns", { shown: drawnCols.toLocaleString(), total: tab.totalCols.toLocaleString() }) : "",
  ].filter(Boolean).join(" · ");

  return (
    <div className="sheet-preview flex min-h-0 flex-col" data-sheet-preview>
      {empty ? (
        <div className="px-3 py-6 text-center text-xs text-sol-text-dim">{uncalculated || t("Empty sheet")}</div>
      ) : (
        // A file the grid cannot draw (whatever it holds) takes down this card and nothing around it.
        <ErrorBoundary key={at} name="SheetPreview" level="inline" silent fallback={() => failed({ message: "This file couldn't be read", code: "invalid" })}>
          <SheetPreviewGrid tab={tab} height={height} />
        </ErrorBoundary>
      )}
      {tabs.length > 1 && (
        <div className="sheet-preview-tabs" role="tablist" ref={tabList} onKeyDown={onTabKey}>
          {tabs.map((x, i) => (
            <button key={i} type="button" role="tab" aria-selected={i === at} tabIndex={i === at ? 0 : -1} onClick={() => setPicked(i)}>
              {x.name}
            </button>
          ))}
        </div>
      )}
      {(note || (uncalculated && actions)) && (
        <div className="flex items-center gap-3 border-t border-sol-border px-3 py-1.5 text-meta text-sol-text-dim">
          <span className="min-w-0 flex-1 tabular-nums">{note}</span>
          {actions}
        </div>
      )}
    </div>
  );
}

export default SheetPreview;
