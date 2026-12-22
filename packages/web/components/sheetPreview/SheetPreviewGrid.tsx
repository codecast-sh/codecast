// One tab of a spreadsheet, read only. A native scroller holds a fixed-layout
// table: the column letters and row numbers stay put, the file's frozen rows
// and columns stay put, and only the rows in view are in the document. Cells
// are text children, never markup, so nothing a file contains can become
// anything but what it says; links go through the caller's allow-list already.
// Click or drag to select a range, shift-click to extend, and copy puts the
// selected cells on the clipboard as tab-separated text.
import { memo, useCallback, useMemo, useRef, useState, type CSSProperties } from "react";
import { colLetters, type CellStyle } from "@codecast/shared/artifacts/sheets";
import { solVar, tint } from "../sheets/cellPaint";
import { PALETTE_HEX } from "../sheets/paletteHex";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { FILL_PCT, useReadsOnFill, type ReadsOn } from "./readableInk";
import { rangeOf, rangeText, type Pos, type Sel } from "./selection";
import type { SheetPreviewTab } from "./parse";

const ROW_H = 24;
const HEAD_H = 24;
const DEF_COL_W = 104;
const MIN_COL_W = 36;
const MAX_COL_W = 480;
const OVERSCAN = 12;
/** A file that freezes half the sheet would leave nothing to scroll. */
const MAX_FROZEN = 5;
/**
 * Characters of a cell the document holds. A cell is one line high and at most
 * MAX_COL_W wide, so the rest of a long text could never be seen, and a sheet
 * of 5,000-character cells would otherwise put tens of megabytes in the page.
 * The title (on hover) and copy give the whole text.
 */
const SHOWN_CHARS = 200;
/** A sheet this little wider than its card (a few px of borders and row numbers) is fitted to it, so its last column is not clipped. */
const FIT_SLACK = 0.97;

/** A frozen count from a file as a whole number of lines: "-5", "1.5" and "x" are damage, not a pane. */
const wholeCount = (n: number | undefined, max: number) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), MAX_FROZEN, max) : 0);

const COLOR_NAMES = new Set(Object.keys(PALETTE_HEX));

/** How wide a column is: what the file set, else the default, taken in a little when that is all it needs to fit in `room` px (0 when not known). */
function widthsOf(tab: SheetPreviewTab, cols: number, room: number): number[] {
  const out = Array.from({ length: cols }, () => DEF_COL_W);
  for (const { col, w } of tab.widths ?? []) if (col >= 1 && col <= cols) out[col - 1] = Math.min(MAX_COL_W, Math.max(MIN_COL_W, w));
  const fit = room / out.reduce((n, w) => n + w, 0);
  if (fit >= 1 || fit < FIT_SLACK) return out;
  const taken = out.map((w) => Math.floor(w * fit));
  // The whole px lost to rounding go back one each, so the sheet ends exactly at the edge.
  const left = room - taken.reduce((n, w) => n + w, 0);
  return taken.map((w, i) => (i < left ? w + 1 : w));
}

export const SheetPreviewGrid = memo(function SheetPreviewGrid({ tab, height }: { tab: SheetPreviewTab; height: number | string }) {
  const rows = tab.rows;
  const cols = Math.max(1, rows.reduce((n, r) => Math.max(n, r.length), 0));
  const frozenRows = wholeCount(tab.frozen?.rows, rows.length);
  const frozenCols = wholeCount(tab.frozen?.cols, cols);
  const rowNumW = 16 + String(rows.length).length * 8;
  const scroller = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState({ top: 0, h: typeof height === "number" ? height : 480, w: 0 });
  const widths = useMemo(() => widthsOf(tab, cols, view.w - rowNumW), [tab, cols, view.w, rowNumW]);
  const readsOn = useReadsOnFill();
  const links = useMemo(() => new Map((tab.links ?? []).map((l) => [`${l.row}:${l.col}`, l.href])), [tab.links]);
  const leftOf = useMemo(() => {
    const out: number[] = [];
    let x = rowNumW;
    for (let c = 0; c < frozenCols; c++) {
      out.push(x);
      x += widths[c];
    }
    return out;
  }, [widths, frozenCols, rowNumW]);

  const total = rowNumW + widths.reduce((n, w) => n + w, 0);
  /** Marks the frame while columns continue past its right edge, which is what draws the fade there. */
  const markMore = useCallback(() => {
    const el = scroller.current;
    const box = el?.parentElement;
    if (!el || !box) return;
    box.toggleAttribute("data-more-right", el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
    // The fade is for the cells, not for a scrollbar that takes room of its own.
    box.style.setProperty("--sp-bar-x", `${el.offsetWidth - el.clientWidth}px`);
    box.style.setProperty("--sp-bar-y", `${el.offsetHeight - el.clientHeight}px`);
  }, []);
  useWatchEffect(markMore, [markMore, total, view.w, view.h]);
  const frame = useRef(0);
  const onScroll = useCallback(() => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const el = scroller.current;
      markMore();
      if (el) setView((v) => (v.top === el.scrollTop ? v : { ...v, top: el.scrollTop }));
    });
  }, [markMore]);
  useWatchEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setView((v) => (v.h === el.clientHeight && v.w === el.clientWidth ? v : { ...v, h: el.clientHeight, w: el.clientWidth }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (frame.current) cancelAnimationFrame(frame.current);
      frame.current = 0;
    };
  }, []);

  // The rows past the frozen ones are windowed; the frozen ones always draw.
  const bodyStart = frozenRows;
  const bodyTop = HEAD_H + frozenRows * ROW_H;
  const first = Math.min(rows.length, bodyStart + Math.max(0, Math.floor((view.top - bodyTop) / ROW_H) - OVERSCAN));
  const last = Math.min(rows.length, bodyStart + Math.max(0, Math.ceil((view.top + view.h - bodyTop) / ROW_H) + OVERSCAN));

  const [sel, setSel] = useState<Sel | null>(null);
  const dragging = useRef(false);
  // A new tab starts unselected and at the top.
  useWatchEffect(() => {
    setSel(null);
    if (scroller.current) scroller.current.scrollTo(0, 0);
  }, [tab]);

  const posOf = (target: EventTarget | null): Pos | null => {
    const cell = (target as HTMLElement | null)?.closest?.("[data-r]") as HTMLElement | null;
    if (!cell) return null;
    return { r: Number(cell.dataset.r), c: Number(cell.dataset.c) };
  };
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("a")) return;
    // A press on the scrollbar or the blank edge of the grid hits no cell and leaves the page as it is.
    const el = (e.target as HTMLElement).closest("[data-r]") as HTMLElement | null;
    if (!el) return;
    // Words selected elsewhere on the page are not what this click is about, and must not win the next copy.
    window.getSelection()?.removeAllRanges();
    const r = Number(el.dataset.r);
    const c = Number(el.dataset.c);
    // The row number selects its whole row, the column letter its whole column.
    const p: Pos = { r: r === 0 ? 1 : r, c: c === 0 ? 1 : c };
    if (e.shiftKey && sel) setSel({ a: sel.a, b: { r: r === 0 ? rows.length : p.r, c: c === 0 ? cols : p.c } });
    else if (c === 0) setSel({ a: { r, c: 1 }, b: { r, c: cols } });
    else if (r === 0) setSel({ a: { r: 1, c }, b: { r: rows.length, c } });
    else setSel({ a: p, b: p });
    dragging.current = r !== 0 && c !== 0;
    scroller.current?.focus({ preventScroll: true });
  };
  /** A cell cut short says its whole value on hover. Which ones are cut is only known once drawn, so it is asked of the one under the pointer. */
  const nameCut = (target: EventTarget) => {
    const cell = (target as HTMLElement).closest?.("td[data-r]") as HTMLElement | null;
    if (!cell) return;
    const text = rows[Number(cell.dataset.r) - 1]?.[Number(cell.dataset.c) - 1] ?? "";
    if (text.length > SHOWN_CHARS || cell.scrollWidth > cell.clientWidth) cell.title = text;
    else cell.removeAttribute("title");
  };
  const onPointerOver = (e: React.PointerEvent) => {
    nameCut(e.target);
    if (!dragging.current || e.buttons !== 1) return;
    const p = posOf(e.target);
    if (p && p.r > 0 && p.c > 0) setSel((s) => (s && (s.b.r !== p.r || s.b.c !== p.c) ? { a: s.a, b: p } : s));
  };
  useWatchEffect(() => {
    const stop = () => { dragging.current = false; };
    window.addEventListener("pointerup", stop);
    return () => window.removeEventListener("pointerup", stop);
  }, []);

  const range = sel && rangeOf(sel);
  const onCopy = (e: React.ClipboardEvent) => {
    // A text selection inside the grid (a link's words) is the browser's to copy; one anywhere else is not.
    const page = window.getSelection();
    if (!range || (page && !page.isCollapsed && page.toString() && scroller.current?.contains(page.anchorNode))) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", rangeText(rows, range));
  };
  /** Scrolls so a cell is in view and not under the frozen lines or the row numbers. */
  const reveal = (p: Pos) => {
    const el = scroller.current;
    if (!el) return;
    if (p.r > frozenRows) {
      const stuck = HEAD_H + frozenRows * ROW_H;
      const top = HEAD_H + (p.r - 1) * ROW_H;
      if (top < el.scrollTop + stuck) el.scrollTop = top - stuck;
      else if (top + ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_H - el.clientHeight;
    }
    if (p.c > frozenCols) {
      const stuck = rowNumW + widths.slice(0, frozenCols).reduce((n, w) => n + w, 0);
      const left = rowNumW + widths.slice(0, p.c - 1).reduce((n, w) => n + w, 0);
      if (left < el.scrollLeft + stuck) el.scrollLeft = left - stuck;
      else if (left + widths[p.c - 1] > el.scrollLeft + el.clientWidth) el.scrollLeft = left + widths[p.c - 1] - el.clientWidth;
    }
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
      e.preventDefault();
      setSel({ a: { r: 1, c: 1 }, b: { r: rows.length, c: cols } });
      return;
    }
    const page = Math.max(1, Math.floor((view.h - HEAD_H) / ROW_H) - 1);
    const jump: Record<string, [number, number]> = {
      ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
      PageUp: [-page, 0], PageDown: [page, 0],
      Home: [0, -cols], End: [0, cols],
    };
    const by = jump[e.key];
    if (!by || e.altKey) return;
    e.preventDefault();
    // The cell the keys move from: the one a range grew from, or its far corner while it grows.
    const from = (e.shiftKey ? sel?.b : sel?.a) ?? { r: 1, c: 1 };
    const wide = e.ctrlKey || e.metaKey;
    const next: Pos = {
      r: Math.min(rows.length, Math.max(1, wide && e.key === "ArrowUp" ? 1 : wide && e.key === "ArrowDown" ? rows.length : wide && e.key === "Home" ? 1 : wide && e.key === "End" ? rows.length : from.r + by[0])),
      c: Math.min(cols, Math.max(1, wide && e.key === "ArrowLeft" ? 1 : wide && e.key === "ArrowRight" ? cols : from.c + by[1])),
    };
    setSel(e.shiftKey && sel ? { a: sel.a, b: next } : { a: next, b: next });
    reveal(next);
  };

  const renderRow = (ri: number, frozen: boolean) => {
    const row = rows[ri];
    const r = ri + 1;
    const top = frozen ? HEAD_H + ri * ROW_H : undefined;
    const lastFrozen = frozen && ri === frozenRows - 1;
    return (
      <tr key={r} style={{ height: ROW_H }} aria-rowindex={r + 1}>
        <th scope="row" className={`sp-rownum${frozen ? " sp-frozen-row" : ""}${range && r >= range.r0 && r <= range.r1 ? " is-sel" : ""}${lastFrozen ? " sp-freeze-y" : ""}`} data-r={r} data-c={0} style={top === undefined ? undefined : { top }}>
          {r}
        </th>
        {Array.from({ length: cols }, (_, ci) => {
          const c = ci + 1;
          const text = row[ci] ?? "";
          const shown = text.length > SHOWN_CHARS ? text.slice(0, SHOWN_CHARS) : text;
          const look = tab.looks?.[(tab.lookRows?.[ri]?.[ci] ?? 0) - 1];
          const href = links.get(`${r}:${c}`);
          const inRange = !!range && r >= range.r0 && r <= range.r1 && c >= range.c0 && c <= range.c1;
          const fc = ci < frozenCols;
          const style: CSSProperties = cellStyle(look, text, readsOn, fc ? leftOf[ci] : undefined, top);
          const cls = `${fc ? "sp-frozen-col " : ""}${frozen ? "sp-frozen-row " : ""}${fc && ci === frozenCols - 1 ? "sp-freeze-x " : ""}${lastFrozen ? "sp-freeze-y " : ""}${inRange ? "is-sel " : ""}${sel && sel.a.r === r && sel.a.c === c ? "is-active" : ""}`;
          return (
            <td key={c} data-r={r} data-c={c} aria-colindex={c + 1} aria-selected={inRange} className={cls || undefined} style={style}>
              {href && text ? (
                <a href={href} target="_blank" rel="noopener noreferrer nofollow" style={fillOf(look) && !readsOn("blue", fillOf(look)!) ? { color: "inherit" } : undefined}>
                  {shown}
                </a>
              ) : (
                shown
              )}
            </td>
          );
        })}
      </tr>
    );
  };

  const gap = (n: number, key: string) =>
    n > 0 ? (
      <tr key={key} className="sp-gap" aria-hidden style={{ height: n * ROW_H }}>
        <td colSpan={cols + 1} style={{ height: n * ROW_H }} />
      </tr>
    ) : null;

  return (
    <div className="sheet-preview-frame">
      <div
        ref={scroller}
        className="sheet-preview-scroll"
        style={{ maxHeight: height }}
        tabIndex={0}
        data-owns-keys
        role="region"
        aria-label={tab.name}
        onScroll={onScroll}
        onPointerDown={onPointerDown}
        onPointerOver={onPointerOver}
        onCopy={onCopy}
        onKeyDown={onKeyDown}
      >
        <table className="sheet-preview-table" style={{ width: total }} role="grid" aria-rowcount={rows.length + 1} aria-colcount={cols + 1} aria-readonly="true">
          <colgroup>
            <col style={{ width: rowNumW }} />
            {widths.map((w, i) => <col key={i} style={{ width: w }} />)}
          </colgroup>
          <thead>
            <tr style={{ height: HEAD_H }} aria-rowindex={1}>
              <th className="sp-corner" />
              {widths.map((_, i) => {
                const c = i + 1;
                const fc = i < frozenCols;
                const cls = `sp-head${fc ? " sp-frozen-col" : ""}${fc && i === frozenCols - 1 ? " sp-freeze-x" : ""}${range && c >= range.c0 && c <= range.c1 ? " is-sel" : ""}`;
                return (
                  <th key={c} data-r={0} data-c={c} scope="col" aria-colindex={c + 1} className={cls} style={fc ? { left: leftOf[i] } : undefined}>
                    {colLetters(c)}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: frozenRows }, (_, i) => renderRow(i, true))}
            {gap(first - bodyStart, "gap-top")}
            {Array.from({ length: Math.max(0, last - first) }, (_, i) => renderRow(first + i, false))}
            {gap(rows.length - last, "gap-bottom")}
          </tbody>
        </table>
      </div>
    </div>
  );
});

/** The palette color a cell is filled with, if any. */
const fillOf = (look: CellStyle | undefined) => (look?.fill && COLOR_NAMES.has(look.fill) ? look.fill : undefined);

/** A file's cell style as CSS: bold, italic, underline, alignment, colors snapped to the sheet palette, and numbers right-aligned. */
function cellStyle(look: CellStyle | undefined, text: string, readsOn: ReadsOn, left: number | undefined, top: number | undefined): CSSProperties {
  const style: CSSProperties = {};
  if (left !== undefined) style.left = left;
  if (top !== undefined) style.top = top;
  const numeric = /^[-+(]?[$€£¥₹]?\d[\d,.]*(?:[eE][-+]?\d+)?%?\)?$/.test(text) || /^\d{1,2}:\d{2}/.test(text);
  style.textAlign = look?.al ?? (numeric ? "right" : "left");
  if (!look) return style;
  if (look.b) style.fontWeight = 600;
  if (look.i) style.fontStyle = "italic";
  if (look.u) style.textDecoration = "underline";
  const fill = fillOf(look);
  // Text that would not read on its own fill takes the page's text color.
  if (look.color && COLOR_NAMES.has(look.color) && (!fill || readsOn(look.color, fill))) style.color = solVar(look.color);
  if (fill) style.backgroundImage = `linear-gradient(${tint(fill, FILL_PCT)}, ${tint(fill, FILL_PCT)})`;
  return style;
}
