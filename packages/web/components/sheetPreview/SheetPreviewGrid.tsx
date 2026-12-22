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

const COLOR_NAMES = new Set(Object.keys(PALETTE_HEX));

/** How wide a column is: what the file set, else the default. */
function widthsOf(tab: SheetPreviewTab, cols: number): number[] {
  const out = Array.from({ length: cols }, () => DEF_COL_W);
  for (const { col, w } of tab.widths ?? []) if (col >= 1 && col <= cols) out[col - 1] = Math.min(MAX_COL_W, Math.max(MIN_COL_W, w));
  return out;
}

export const SheetPreviewGrid = memo(function SheetPreviewGrid({ tab, height }: { tab: SheetPreviewTab; height: number | string }) {
  const rows = tab.rows;
  const cols = Math.max(1, rows.reduce((n, r) => Math.max(n, r.length), 0));
  const widths = useMemo(() => widthsOf(tab, cols), [tab, cols]);
  const frozenRows = Math.min(tab.frozen?.rows ?? 0, MAX_FROZEN, rows.length);
  const frozenCols = Math.min(tab.frozen?.cols ?? 0, MAX_FROZEN, cols);
  const rowNumW = 16 + String(rows.length).length * 8;
  const styles = useMemo(() => new Map((tab.styles ?? []).map((s) => [`${s.row}:${s.col}`, s.style])), [tab.styles]);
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

  const scroller = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState({ top: 0, h: typeof height === "number" ? height : 480 });
  const frame = useRef(0);
  const onScroll = useCallback(() => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const el = scroller.current;
      if (el) setView((v) => (v.top === el.scrollTop ? v : { ...v, top: el.scrollTop }));
    });
  }, []);
  useWatchEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setView((v) => (v.h === el.clientHeight ? v : { ...v, h: el.clientHeight }));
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
    const el = (e.target as HTMLElement).closest("[data-r]") as HTMLElement | null;
    if (!el) return;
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
  const onPointerOver = (e: React.PointerEvent) => {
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
    // A text selection inside the grid (a link's words) is the browser's to copy.
    if (!range || window.getSelection()?.toString()) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", rangeText(rows, range));
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
      e.preventDefault();
      setSel({ a: { r: 1, c: 1 }, b: { r: rows.length, c: cols } });
    }
  };

  const total = rowNumW + widths.reduce((n, w) => n + w, 0);
  const renderRow = (ri: number, frozen: boolean) => {
    const row = rows[ri];
    const r = ri + 1;
    const top = frozen ? HEAD_H + ri * ROW_H : undefined;
    const lastFrozen = frozen && ri === frozenRows - 1;
    return (
      <tr key={r} style={{ height: ROW_H }}>
        <th className={`sp-rownum${frozen ? " sp-frozen-row" : ""}${range && r >= range.r0 && r <= range.r1 ? " is-sel" : ""}${lastFrozen ? " sp-freeze-y" : ""}`} data-r={r} data-c={0} style={top === undefined ? undefined : { top }}>
          {r}
        </th>
        {Array.from({ length: cols }, (_, ci) => {
          const c = ci + 1;
          const text = row[ci] ?? "";
          const look = styles.get(`${r}:${c}`);
          const href = links.get(`${r}:${c}`);
          const inRange = !!range && r >= range.r0 && r <= range.r1 && c >= range.c0 && c <= range.c1;
          const fc = ci < frozenCols;
          const style: CSSProperties = cellStyle(look, text, fc ? leftOf[ci] : undefined, top);
          const cls = `${fc ? "sp-frozen-col " : ""}${frozen ? "sp-frozen-row " : ""}${fc && ci === frozenCols - 1 ? "sp-freeze-x " : ""}${lastFrozen ? "sp-freeze-y " : ""}${inRange ? "is-sel " : ""}${sel && sel.a.r === r && sel.a.c === c ? "is-active" : ""}`;
          return (
            <td key={c} data-r={r} data-c={c} className={cls || undefined} style={style} title={text.length > 40 ? text.slice(0, 600) : undefined}>
              {href && text ? (
                <a href={href} target="_blank" rel="noopener noreferrer nofollow">
                  {text}
                </a>
              ) : (
                text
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
    <div
      ref={scroller}
      className="sheet-preview-scroll"
      style={{ maxHeight: height }}
      tabIndex={0}
      role="region"
      aria-label={tab.name}
      onScroll={onScroll}
      onPointerDown={onPointerDown}
      onPointerOver={onPointerOver}
      onCopy={onCopy}
      onKeyDown={onKeyDown}
    >
      <table className="sheet-preview-table" style={{ width: total }}>
        <colgroup>
          <col style={{ width: rowNumW }} />
          {widths.map((w, i) => <col key={i} style={{ width: w }} />)}
        </colgroup>
        <thead>
          <tr style={{ height: HEAD_H }}>
            <th className="sp-corner" />
            {widths.map((_, i) => {
              const c = i + 1;
              const fc = i < frozenCols;
              const cls = `sp-head${fc ? " sp-frozen-col" : ""}${fc && i === frozenCols - 1 ? " sp-freeze-x" : ""}${range && c >= range.c0 && c <= range.c1 ? " is-sel" : ""}`;
              return (
                <th key={c} data-r={0} data-c={c} className={cls} style={fc ? { left: leftOf[i] } : undefined}>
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
  );
});

/** A file's cell style as CSS: bold, italic, underline, alignment, colors snapped to the sheet palette, and numbers right-aligned. */
function cellStyle(look: CellStyle | undefined, text: string, left: number | undefined, top: number | undefined): CSSProperties {
  const style: CSSProperties = {};
  if (left !== undefined) style.left = left;
  if (top !== undefined) style.top = top;
  const numeric = /^[-+(]?[$€£¥₹]?\d[\d,.]*(?:[eE][-+]?\d+)?%?\)?$/.test(text) || /^\d{1,2}:\d{2}/.test(text);
  style.textAlign = look?.al ?? (numeric ? "right" : "left");
  if (!look) return style;
  if (look.b) style.fontWeight = 600;
  if (look.i) style.fontStyle = "italic";
  if (look.u) style.textDecoration = "underline";
  if (look.color && COLOR_NAMES.has(look.color)) style.color = solVar(look.color);
  if (look.fill && COLOR_NAMES.has(look.fill)) style.backgroundImage = `linear-gradient(${tint(look.fill, 22)}, ${tint(look.fill, 22)})`;
  return style;
}
