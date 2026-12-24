// The body of a document: blocks (paragraphs, tables, text boxes), the runs
// inside paragraphs and what they hold. A block is pushed only once it is whole,
// so a read that runs out of budget keeps every block it finished and nothing
// half-built. Nesting is followed to a depth and stepped over past it.
import { PREVIEW_MAX_HREF } from "../filePreview/limits";
import { snapColor } from "../sheets/paletteHex";
import { safeLink } from "../filePreview/safeLink";
import { unescapeUpTo } from "../filePreview/unescape";
import type { Ctx, NoteKind } from "./context";
import { readDrawing } from "./drawing";
import { put } from "./inline";
import { fitTicks, ticksOf, wordAfter } from "./layout";
import {
  DOC_PREVIEW_MAX_COLS,
  DOC_PREVIEW_MAX_FIELD_DEPTH,
  DOC_PREVIEW_MAX_INDENT_PX,
  DOC_PREVIEW_MAX_INSTR,
  DOC_PREVIEW_MAX_PARA_CHARS,
  DOC_PREVIEW_MAX_PARA_LINES,
  DOC_PREVIEW_MAX_PARA_TICKS,
  DOC_PREVIEW_MAX_ROWSPAN,
  DOC_PREVIEW_MAX_RUN_CHARS,
  DOC_PREVIEW_MAX_SPAN,
  DOC_PREVIEW_MAX_TABLE_DEPTH,
} from "./limits";
import type { Block, Cell, Inline, Para, Row } from "./model";
import { eachChild, intAttr, isOn, Walk } from "../filePreview/walk";
import { mergeP, mergeR, px, readPPr, readRPr, type PProps, type RProps } from "./props";
import { headingOf } from "./styles";
import { symbolText } from "./symbols";
import { Cut, Damaged, type Scanner } from "../filePreview/xml";

export type Depth = { table: number; box: number };

/** The state of the paragraph being read. */
export type St = {
  ctx: Ctx;
  sc: Scanner;
  /** Where finished blocks go. */
  out: Block[];
  para: Para;
  /** Text boxes met inside the paragraph: they are blocks, drawn after it. */
  after: Block[];
  baseR: RProps;
  href?: string;
  d: Depth;
  /** Something a person sees is in the paragraph (text that is not blank, an image, a mark): a page break before it takes nothing from the paragraph. */
  visible: boolean;
  /** Characters, line breaks and ticks of layout the paragraph has taken in through `addText`, against what one paragraph may hold. */
  chars: number;
  lines: number;
  ticks: number;
  /** Characters of the word the text taken so far ends in (layout.ts `ticksOf`): the next text may join it, and the word goes on. */
  word: number;
};
type RunState = { eff: RProps };
type WalkResult = (typeof Walk)[keyof typeof Walk] | void;

const HEX6 = /^[0-9a-fA-F]{6}$/;

// ── Blocks ──────────────────────────────────────────────────────────────────

/** Reads the children of the element the scanner has just opened as blocks. */
export function readBlocks(ctx: Ctx, sc: Scanner, out: Block[], d: Depth): void {
  eachChild(sc, (name) => blockChild(ctx, sc, name, out, d));
}

/** What a `Requires` names that this reader cannot draw: a 3D model has a picture in the fallback, which is the one to show. */
const cannotDraw = (requires: string | undefined) => requires !== undefined && requires.split(" ").includes("am3d");

/**
 * Of an `mc:AlternateContent` exactly one branch is read: the first `mc:Choice` that asks for nothing the reader cannot draw,
 * else the `mc:Fallback`. Reading two would draw a text box twice, or a choice and its fallback both.
 */
export function alternate(ctx: Ctx, sc: Scanner, read: () => void): void {
  if (!ctx.enter()) return;
  let chosen = false;
  eachChild(sc, (name) => {
    if (chosen) return;
    if (!(name === "mc:Choice" ? !cannotDraw(sc.attr("Requires")) : name === "mc:Fallback")) return;
    chosen = true;
    read();
    return Walk.Done;
  });
  ctx.leave();
}

function blockChild(ctx: Ctx, sc: Scanner, name: string, out: Block[], d: Depth): WalkResult {
  switch (name) {
    case "w:p":
      readParagraph(ctx, sc, out, d);
      return Walk.Done;
    case "w:tbl":
      readTable(ctx, sc, out, d);
      return Walk.Done;
    // Containers with no meaning of their own, and tracked insertions, which show.
    case "w:sdt":
    case "w:sdtContent":
    case "w:customXml":
    case "w:ins":
    case "w:moveTo":
      return Walk.Into;
    case "mc:AlternateContent":
      alternate(ctx, sc, () => readBlocks(ctx, sc, out, d));
      return Walk.Done;
  }
}

// ── Tables ──────────────────────────────────────────────────────────────────

function readTable(ctx: Ctx, sc: Scanner, out: Block[], d: Depth): void {
  if (d.table >= DOC_PREVIEW_MAX_TABLE_DEPTH) {
    ctx.spendBlock();
    out.push({ k: "ph", what: "nested" });
    sc.skip();
    return;
  }
  const rows: Row[] = [];
  /** The cell that starts a vertical merge, by the column it sits in, so the rows under it can lengthen it. */
  const open: Array<Cell | undefined> = [];
  const inner: Depth = { table: d.table + 1, box: d.box };
  // The table is a block from its first row on: its place is taken now, so that a table which runs out of budget
  // can still be kept as far as it got.
  ctx.spendBlock();
  try {
    eachChild(sc, (name) => {
      if (name === "w:tr") {
        readRow(ctx, sc, rows, open, inner);
        return Walk.Done;
      }
      if (name === "w:sdt" || name === "w:sdtContent") return Walk.Into;
    });
  } catch (e) {
    // A table that ran out of budget keeps the rows it finished.
    if (e instanceof Cut && rows.length) out.push({ k: "table", rows });
    throw e;
  }
  if (rows.length) out.push({ k: "table", rows });
}

/** The columns a cell at `col` may span: past the row's cap it is cut short, and the document says so. */
function fit(ctx: Ctx, col: number, span: number): number {
  const room = DOC_PREVIEW_MAX_COLS - col;
  if (span <= room) return span;
  ctx.cut = true;
  return room;
}

function readRow(ctx: Ctx, sc: Scanner, rows: Row[], open: Array<Cell | undefined>, d: Depth): void {
  ctx.spendCell();
  const row: Row = { cells: [] };
  let col = 0;
  let deleted = false;
  eachChild(sc, (name) => {
    if (name === "w:trPr") {
      eachChild(sc, (n) => {
        if (n === "w:tblHeader" && isOn(sc.attr("w:val"))) row.head = true;
        else if (n === "w:del") deleted = true;
        else if (n === "w:gridBefore") {
          const before = intAttr(sc.attr("w:val"), 0, DOC_PREVIEW_MAX_SPAN, 0) ?? 0;
          const span = before > 0 ? fit(ctx, col, before) : 0;
          if (span > 0) {
            ctx.cell(row, { blocks: [], ...(span > 1 ? { span } : {}) });
            col += span;
          }
        }
      });
      return Walk.Done;
    }
    if (name === "w:tc" && deleted) {
      // A row a tracked change deleted is not read: what it holds is not shown, and only its field marks and the merges it
      // starts count (a merge begun in a row that is gone is not one the next row continues).
      col = readCell(ctx, sc, row, open, col, d, true);
      return Walk.Done;
    }
    if (name === "w:tc") {
      // A row past its columns is cut where it is: the cells that would come after it are not read.
      if (col >= DOC_PREVIEW_MAX_COLS) {
        ctx.cut = true;
        return;
      }
      col = readCell(ctx, sc, row, open, col, d);
      return Walk.Done;
    }
    if (name === "w:sdt" || name === "w:sdtContent") return Walk.Into;
  });
  if (!deleted) rows.push(row);
}

/** Reads one cell into `row` and returns the column after it. A cell that continues a merge from above is not a cell: it lengthens the one above. */
function readCell(ctx: Ctx, sc: Scanner, row: Row, open: Array<Cell | undefined>, col: number, d: Depth, dead = false): number {
  let span = 1;
  let merge: "restart" | "continue" | undefined;
  let fill: Cell["fill"];
  const blocks: Block[] = [];
  eachChild(sc, (name) => {
    if (name === "w:tcPr") {
      eachChild(sc, (n) => {
        if (n === "w:gridSpan") span = intAttr(sc.attr("w:val"), 1, DOC_PREVIEW_MAX_SPAN, 1) ?? 1;
        else if (n === "w:vMerge") merge = sc.attr("w:val") === "restart" ? "restart" : "continue";
        else if (n === "w:shd") {
          const v = sc.attr("w:fill") ?? "";
          if (HEX6.test(v)) fill = snapColor(v, "fill");
        }
      });
      return Walk.Done;
    }
    if (dead) {
      fieldMarksOf(ctx, sc);
      return Walk.Done;
    }
    return blockChild(ctx, sc, name, blocks, d);
  });
  span = fit(ctx, col, span);
  if (dead) {
    ctx.spendCell();
    // A merge that a deleted row began is gone with it; one it only continues goes on through it.
    if (merge !== "continue") for (let i = 0; i < span; i++) open[col + i] = undefined;
    return col + span;
  }
  const above = merge === "continue" ? open[col] : undefined;
  if (merge === "continue" && above) {
    ctx.spendCell();
    above.rowSpan = Math.min(DOC_PREVIEW_MAX_ROWSPAN, (above.rowSpan ?? 1) + 1);
    return col + span;
  }
  // A continuation with nothing above it (the row that began the merge is gone, or never was) falls through: a cell of its own.
  const cell: Cell = { blocks };
  if (span > 1) cell.span = span;
  if (fill) cell.fill = fill;
  open[col] = merge === "restart" ? cell : undefined;
  for (let i = 1; i < span; i++) open[col + i] = undefined;
  ctx.cell(row, cell);
  return col + span;
}

// ── Paragraphs ──────────────────────────────────────────────────────────────

const newPara = (like?: Para): Para => ({ k: "p", ...(like?.align ? { align: like.align } : {}), ...(like?.rtl ? { rtl: true as const } : {}), ...(like?.ind ? { ind: like.ind } : {}), runs: [] });

function readParagraph(ctx: Ctx, sc: Scanner, out: Block[], d: Depth): void {
  const st: St = { ctx, sc, out, para: newPara(), after: [], baseR: {}, d, visible: false, chars: 0, lines: 0, ticks: 0, word: 0 };
  const direct: PProps = {};
  let begun = false;
  /** Once the paragraph's own properties are read (they come first), its style, heading level, list number and layout are known. */
  const begin = () => {
    if (begun) return;
    begun = true;
    const style = ctx.styles.paragraph(direct.style);
    const eff = mergeP(style.p, direct);
    st.baseR = style.r;
    const outline = eff.outline;
    const level = outline !== undefined ? (outline <= 8 ? Math.min(6, outline + 1) : undefined) : headingOf(direct.style, style.name);
    if (level) st.para.h = level;
    if (eff.pageBreakBefore && out.length > 0) {
      ctx.spendBlock();
      out.push({ k: "pb" });
    }
    // Counters move for every numbered paragraph, kept or not, as Word's do.
    const list = eff.numId ? ctx.numbering.next(eff.numId, eff.ilvl ?? 0) : undefined;
    // A numbered heading shows its number in its text, as Word does, and is not a list item.
    // A label is a few characters at most (a level's text is cut at 64 and takes at most nine numbers), spent from the document's.
    if (list && level) {
      if (list.label) addText(st, `${list.label} `, {}, false);
    } else if (list) {
      ctx.spend(list.label.length);
      st.para.list = list;
    }
    if (eff.align && eff.align !== "start") st.para.align = eff.align;
    if (eff.bidi) st.para.rtl = true;
    if (eff.ind && !list) {
      const ind: NonNullable<Para["ind"]> = {};
      const l = px(eff.ind.l);
      const r = px(eff.ind.r);
      let f = px(eff.ind.f, -DOC_PREVIEW_MAX_INDENT_PX);
      // A first line hangs no further than the left indent: past it, it would start off the page.
      if (f !== undefined && f < 0) f = Math.max(f, -(l ?? 0));
      if (l) ind.l = l;
      if (r) ind.r = r;
      if (f) ind.f = f;
      if (l || r || f) st.para.ind = ind;
    }
  };
  eachChild(sc, (name) => {
    if (name === "w:pPr") {
      readPPr(sc, direct);
      return Walk.Done;
    }
    begin();
    return contentChild(st, name);
  });
  begin();
  finishPara(st);
  closeInstructions(ctx);
}

/**
 * A field's instruction ends with its paragraph: one that has not reached its `separate` by then never will in a file Word
 * wrote, and left open it would hide the rest of the document. A field in its result goes on across paragraphs.
 */
function closeInstructions(ctx: Ctx): void {
  while (ctx.fields.length && ctx.fields[ctx.fields.length - 1].phase === "instr") ctx.fields.pop();
  ctx.fieldOverflow = 0;
}

/** Puts the paragraph in the blocks if it holds anything but space, then the text boxes it carried. */
function finishPara(st: St): void {
  const { para } = st;
  if (para.runs.some((r) => r.k !== "t" || /\S/.test(r.text))) {
    st.ctx.spendBlock();
    st.out.push(para);
  }
  for (const box of st.after) st.out.push(box);
  st.after = [];
}

/** A page break inside a paragraph ends it there: what comes after is a paragraph of its own. */
function breakPage(st: St): void {
  // Nothing is in the paragraph yet: the break comes before it, and it keeps its heading or its number.
  if (!st.visible) {
    st.ctx.spendBlock();
    st.out.push({ k: "pb" });
    return;
  }
  finishPara(st);
  st.ctx.spendBlock();
  st.out.push({ k: "pb" });
  st.para = newPara(st.para);
  st.chars = 0;
  st.lines = 0;
  st.ticks = 0;
  st.word = 0;
  st.visible = false;
}

/** Reads the children of an open element inside a paragraph (a hyperlink, a field result). */
function readContent(st: St): void {
  eachChild(st.sc, (name) => contentChild(st, name));
}

function contentChild(st: St, name: string): WalkResult {
  const { ctx, sc } = st;
  switch (name) {
    case "w:r":
      readRun(st);
      return Walk.Done;
    case "w:hyperlink": {
      if (!ctx.enter()) return;
      const saved = st.href;
      st.href = ctx.linkOf(sc.attr("r:id")) ?? saved;
      readContent(st);
      st.href = saved;
      ctx.leave();
      return Walk.Done;
    }
    case "w:fldSimple": {
      if (!ctx.enter()) return;
      ctx.fields.push({ phase: "result", instr: "", href: linkOfInstruction(sc.attr("w:instr") ?? "") });
      readContent(st);
      ctx.fields.pop();
      ctx.leave();
      return Walk.Done;
    }
    case "m:oMath":
    case "m:oMathPara":
      if (!ctx.inInstruction) put(st, { k: "ph", what: "equation" });
      return;
    case "mc:AlternateContent":
      alternate(ctx, sc, () => readContent(st));
      return Walk.Done;
    // A deletion shows nothing, but the field marks in it still count: a field that starts outside and ends in a deletion must end.
    case "w:del":
    case "w:moveFrom":
      fieldMarksIn(st);
      return Walk.Done;
    // Containers with no meaning of their own, and tracked insertions, which show. A deletion is stepped over.
    case "w:ins":
    case "w:moveTo":
    case "w:smartTag":
    case "w:customXml":
    case "w:sdt":
    case "w:sdtContent":
    case "w:bdo":
    case "w:dir":
      return Walk.Into;
  }
}

// ── Runs ────────────────────────────────────────────────────────────────────

/** Steps over an element that is not shown, keeping the fields it opens and closes. */
function fieldMarksIn(st: St): void {
  fieldMarksOf(st.ctx, st.sc);
}

function fieldMarksOf(ctx: Ctx, sc: Scanner): void {
  if (sc.empty) return;
  const target = sc.depth - 1;
  while (sc.depth > target) {
    if (!sc.next()) return;
    if (sc.type === 1 && sc.name === "w:fldChar") fieldChar(ctx, sc.attr("w:fldCharType"));
  }
}

function readRun(st: St): void {
  readRunBody(st, { eff: st.baseR });
}

function readRunBody(st: St, rs: RunState): void {
  eachChild(st.sc, (name) => runChild(st, rs, name));
}

const same = (a: Inline & { k: "t" }, b: Inline & { k: "t" }) =>
  !a.rt && !b.rt && a.b === b.b && a.i === b.i && a.u === b.u && a.s === b.s && a.v === b.v && a.c === b.c && a.f === b.f && a.href === b.href;

/**
 * How much of `text` a paragraph may still take: at most `chars` characters and `lines` line breaks, never ending between
 * the halves of a surrogate pair. One pass, and no more of the text than is kept.
 */
function clip(text: string, chars: number, lines: number): number {
  if (chars <= 0) return 0;
  let end = Math.min(text.length, chars);
  for (let at = text.indexOf("\n"); at >= 0 && at < end; at = text.indexOf("\n", at + 1)) {
    if (lines-- <= 0) {
      end = at;
      break;
    }
  }
  const last = text.charCodeAt(end - 1);
  return end < text.length && last >= 0xd800 && last <= 0xdbff ? end - 1 : end;
}

/**
 * The one door every character of text goes through into a paragraph (a run's text, a tab, a break, a symbol, a label): it
 * spends the document's characters and the paragraph's own characters and line breaks, so that no way of spelling text can
 * be had for nothing. What does not fit is dropped, and the document says it was cut.
 */
function take(st: St, text: string): string {
  const room = st.ctx.room();
  let keep = clip(text, Math.min(room, DOC_PREVIEW_MAX_PARA_CHARS - st.chars), DOC_PREVIEW_MAX_PARA_LINES - st.lines);
  keep = fitTicks(text, keep, DOC_PREVIEW_MAX_PARA_TICKS - st.ticks, st.word);
  if (keep < text.length) {
    st.ctx.cut = true;
    text = text.slice(0, keep);
  }
  st.chars += text.length;
  st.ticks += ticksOf(text, st.word);
  st.word = wordAfter(text, st.word);
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) st.lines++;
  st.ctx.spendChars(text.length);
  return text;
}

/** Adds text in the look `eff` gives it; a run in the look of the one before it joins it. Text that `shows` nothing a person reads (a heading's number) leaves the paragraph as empty as it found it. */
function addText(st: St, raw: string, eff: RProps, shows = true): void {
  const text = raw && take(st, raw);
  if (!text) return;
  const item: Inline & { k: "t" } = { k: "t", text };
  const bold = eff.rtl && eff.bCs !== undefined ? eff.bCs : eff.b;
  const italic = eff.rtl && eff.iCs !== undefined ? eff.iCs : eff.i;
  if (bold) item.b = true;
  if (italic) item.i = true;
  if (eff.u) item.u = true;
  if (eff.s) item.s = true;
  if (eff.v) item.v = eff.v;
  if (eff.c) item.c = eff.c;
  if (eff.f) item.f = eff.f;
  const href = st.href ?? st.ctx.fieldHref;
  if (href) item.href = href;
  if (shows && /\S/.test(text)) st.visible = true;
  const last = st.para.runs[st.para.runs.length - 1];
  if (last?.k === "t" && same(last, item)) last.text += text;
  else {
    // An address is an attribute of every item that carries it, so it is spent as text once for each item.
    if (href) st.ctx.spendChars(href.length);
    st.ctx.inline(st.para.runs, item);
  }
}

/** What XML counts as white space; the Unicode spaces (no-break, ideographic) are text. */
const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 13;
function trimXml(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && isSpace(s.charCodeAt(a))) a++;
  while (b > a && isSpace(s.charCodeAt(b - 1))) b--;
  return s.slice(a, b);
}

/**
 * The text a run holds, cut before it is unescaped (a run can spend 240 KB on 47 MB of `&lt;`) and within what
 * one run and the document may still keep. A cut run says so in the footer. It spends nothing: `addText` does.
 */
function keep(ctx: Ctx, raw: string): string {
  const room = Math.min(DOC_PREVIEW_MAX_RUN_CHARS, ctx.room());
  const text = unescapeUpTo(raw, room + 1);
  // `unescapeUpTo` reads ten raw characters for each it keeps; a text longer than that was cut before it was read.
  if (text.length <= room && raw.length <= (room + 1) * 10) return text;
  ctx.cut = true;
  const last = text.charCodeAt(room - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? room - 1 : room);
}

/** A field's begin, separate and end marks: the instruction is never shown, the result is. */
function fieldChar(ctx: Ctx, type: string | undefined): void {
  if (type === "begin") {
    if (ctx.fields.length >= DOC_PREVIEW_MAX_FIELD_DEPTH) ctx.fieldOverflow++;
    else ctx.fields.push({ phase: "instr", instr: "" });
  } else if (type === "separate") {
    const field = ctx.fields[ctx.fields.length - 1];
    if (field && ctx.fieldOverflow === 0) {
      field.phase = "result";
      field.href = linkOfInstruction(field.instr);
    }
  } else if (type === "end") {
    if (ctx.fieldOverflow > 0) ctx.fieldOverflow--;
    else ctx.fields.pop();
  }
}

/** The address a HYPERLINK field names, when it is one a person may be sent to. */
function linkOfInstruction(instr: string): string | undefined {
  const url = /^\s*HYPERLINK\s+"([^"]*)"/i.exec(instr.slice(0, DOC_PREVIEW_MAX_INSTR))?.[1];
  return url === undefined || url.length > PREVIEW_MAX_HREF ? undefined : safeLink(url);
}

function runChild(st: St, rs: RunState, name: string): WalkResult {
  const { ctx, sc } = st;
  const show = () => !ctx.inInstruction && !rs.eff.hide;
  switch (name) {
    case "w:rPr": {
      const direct: RProps = {};
      readRPr(sc, direct);
      rs.eff = mergeR(mergeR(st.baseR, ctx.styles.resolve(direct.style).r), direct);
      return Walk.Done;
    }
    case "w:t": {
      if (!show()) return;
      const preserve = sc.attr("xml:space") === "preserve";
      const raw = sc.text();
      addText(st, keep(ctx, preserve ? raw : trimXml(raw)), rs.eff);
      return;
    }
    case "w:tab":
    case "w:ptab":
      if (show()) addText(st, "\t", rs.eff);
      return;
    case "w:cr":
      if (show()) addText(st, "\n", rs.eff);
      return;
    case "w:noBreakHyphen":
      if (show()) addText(st, "\u2011", rs.eff);
      return;
    case "w:br": {
      if (!show()) return;
      const type = sc.attr("w:type");
      if (type === "page") breakPage(st);
      else addText(st, "\n", rs.eff);
      return;
    }
    case "w:footnoteReference":
    case "w:endnoteReference": {
      if (!show()) return;
      const kind: NoteKind = name === "w:footnoteReference" ? "footnote" : "endnote";
      const id = sc.attr("w:id");
      const note = id === undefined ? undefined : ctx.noteNumber(kind, id);
      if (note) put(st, { k: "fn", n: note.n, ...(note.first ? { first: true as const } : {}) });
      return;
    }
    case "w:fldChar":
      fieldChar(ctx, sc.attr("w:fldCharType"));
      return;
    case "w:sym":
      if (show()) addText(st, symbolText(sc.attr("w:font"), sc.attr("w:char")), rs.eff);
      return;
    case "w:instrText": {
      const field = ctx.fields[ctx.fields.length - 1];
      if (!field || field.phase !== "instr" || ctx.fieldOverflow > 0 || field.instr.length >= DOC_PREVIEW_MAX_INSTR) return;
      field.instr += unescapeUpTo(sc.text(), DOC_PREVIEW_MAX_INSTR - field.instr.length);
      return;
    }
    case "w:drawing":
    case "w:pict":
      if (show()) readDrawing(st, readBlocks);
      return Walk.Done;
    case "w:object":
      if (show()) put(st, { k: "ph", what: "object" });
      return;
    case "m:oMath":
    case "m:oMathPara":
      if (show()) put(st, { k: "ph", what: "equation" });
      return;
    case "mc:AlternateContent":
      alternate(ctx, sc, () => readRunBody(st, rs));
      return Walk.Done;
    case "w:ruby": {
      if (!ctx.enter()) return;
      const into = { base: [] as Inline[], rt: [] as Inline[] };
      const saved = st.para.runs;
      eachChild(sc, (n) => {
        if (n !== "w:rt" && n !== "w:rubyBase") return;
        st.para.runs = n === "w:rt" ? into.rt : into.base;
        readContent(st);
        return Walk.Done;
      });
      st.para.runs = saved;
      ctx.leave();
      const join = (items: Inline[]) => items.map((i) => (i.k === "t" ? i.text : "")).join("");
      const first = into.base.find((i): i is Inline & { k: "t" } => i.k === "t");
      const text = join(into.base);
      if (first && text) put(st, { ...first, text, rt: join(into.rt) || undefined });
      return Walk.Done;
    }
  }
}

// ── Notes ───────────────────────────────────────────────────────────────────

/** The blocks of the notes a document mentions, by id, from a footnotes or endnotes part; the scanner is at its start. */
export function readNotes(ctx: Ctx, sc: Scanner, tag: "w:footnote" | "w:endnote", wanted: Set<string>): Map<string, Block[]> {
  const notes = new Map<string, Block[]>();
  try {
    while (sc.next()) {
      if (sc.type !== 1 || sc.name !== tag) continue;
      const id = sc.attr("w:id");
      if (id === undefined || !wanted.has(id) || notes.has(id)) {
        sc.skip();
        continue;
      }
      const blocks: Block[] = [];
      readBlocks(ctx, sc, blocks, { table: 0, box: 0 });
      notes.set(id, blocks);
    }
  } catch (e) {
    if (!(e instanceof Cut)) throw e;
    ctx.cut = true;
  }
  return notes;
}

/** The blocks of the main document part; the scanner is at its start. A read that runs out of budget keeps the blocks it finished. */
export function readBody(ctx: Ctx, sc: Scanner): Block[] {
  const blocks: Block[] = [];
  try {
    let found = false;
    while (sc.next()) {
      if (sc.type === 1 && sc.name === "w:body") {
        found = true;
        readBlocks(ctx, sc, blocks, { table: 0, box: 0 });
        break;
      }
    }
    // A main part with no body is not a document that happens to be empty.
    if (!found) throw new Damaged();
  } catch (e) {
    if (!(e instanceof Cut)) throw e;
    ctx.cut = true;
  }
  return blocks;
}
