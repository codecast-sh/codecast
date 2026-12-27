// The body of a document: blocks (paragraphs, tables, text boxes), the runs
// inside paragraphs and what they hold. A block is pushed only once it is whole,
// so a read that runs out of budget keeps every block it finished and nothing
// half-built. Nesting is followed to a depth and stepped over past it.
import { unescapeUpTo } from "../filePreview/unescape";
import type { Ctx, NoteKind } from "./context";
import { readDrawing } from "./drawing";
import { closeInstructions, fieldChar, fieldMarksOf, linkOfInstruction, readControlAnswer, readFormData, simpleFieldEnded } from "./fields";
import { put } from "./inline";
import { fitTicks, ticksOf, wordAfter } from "./layout";
import {
  DOC_PREVIEW_MAX_INDENT_PX,
  DOC_PREVIEW_MAX_INSTR,
  DOC_PREVIEW_MAX_PARA_CHARS,
  DOC_PREVIEW_MAX_PARA_LINES,
  DOC_PREVIEW_MAX_PARA_TICKS,
  DOC_PREVIEW_MAX_RUN_CHARS,
} from "./limits";
import type { Block, Inline, Para } from "./model";
import { eachChild, Walk } from "../filePreview/walk";
import { mergeP, mergeR, px, readPPr, readRPr, type PProps, type RProps } from "./props";
import { headingOf } from "./styles";
import { readTable } from "./table";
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
  /** A note reference with a mark of its own, shown with a star until the text that is its mark comes: in its run, or in the next one. */
  pending?: { kind: NoteKind; id: string; item: Inline & { k: "fn" }; age: number };
};
/** The run being read: its look. */
type RunState = { eff: RProps };
type WalkResult = (typeof Walk)[keyof typeof Walk] | void;

// ── Blocks ──────────────────────────────────────────────────────────────────

/** Reads the children of the element the scanner has just opened as blocks. */
export function readBlocks(ctx: Ctx, sc: Scanner, out: Block[], d: Depth): void {
  eachChild(sc, (name) => blockChild(ctx, sc, name, out, d));
}

/** What a `Requires` names that this reader cannot draw: a 3D model or a stroke of ink has a picture in the fallback, which is the one to show. */
const cannotDraw = (requires: string | undefined) => requires !== undefined && requires.split(" ").some((r) => r === "am3d" || r === "wpi");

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
  // Nothing to take: every choice asks for what cannot be drawn, and there is no fallback to show instead.
  if (!chosen) ctx.omit();
  ctx.leave();
}

function blockChild(ctx: Ctx, sc: Scanner, name: string, out: Block[], d: Depth): WalkResult {
  switch (name) {
    case "w:p":
      readParagraph(ctx, sc, out, d);
      return Walk.Done;
    case "w:tbl":
      readTable(ctx, sc, out, d, blockChild);
      return Walk.Done;
    // Another document, merged in by a reference: its text is in a part this reader does not read.
    case "w:altChunk":
      ctx.spendBlock();
      out.push({ k: "ph", what: "embedded" });
      return;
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
    default:
      ctx.unknown(name);
  }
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
    // A paragraph whose mark a tracked change deleted is gone once it is accepted, and takes no number.
    const list = eff.numId && !direct.markDeleted ? ctx.numbering.next(eff.numId, eff.ilvl ?? 0) : undefined;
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
  // An instruction that was never closed has no result: a form field's answer is shown, as at its end.
  for (const field of closeInstructions(ctx)) if (field.answer && ctx.seen === field.seen) addText(st, field.answer, st.baseR);
  finishPara(st);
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
      const instr = sc.attr("w:instr") ?? "";
      const seen = ctx.seen;
      ctx.fields.push({ phase: "result", instr: "", href: linkOfInstruction(instr), seen });
      readContent(st);
      ctx.fields.pop();
      simpleFieldEnded(ctx, instr, seen);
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
    case "w:bdo":
    case "w:dir":
      return Walk.Into;
    case "w:sdt":
      readControl(st);
      return Walk.Done;
    // Another document, merged in by a reference: its text is in a part this reader does not read.
    case "w:subDoc":
      put(st, { k: "ph", what: "embedded" });
      return;
    default:
      ctx.unknown(name);
  }
}

/**
 * A content control inside a paragraph: its content is read as the paragraph's own. A control whose content holds nothing (a check box
 * that holds no glyph, a drop-down with an empty run) shows the answer its properties hold.
 */
function readControl(st: St): void {
  const { ctx, sc } = st;
  if (!ctx.enter()) return;
  let answer: string | undefined;
  const seen = ctx.seen;
  eachChild(sc, (name) => {
    if (name === "w:sdtPr") {
      answer = readControlAnswer(sc);
      return Walk.Done;
    }
    if (name === "w:sdtContent") {
      readContent(st);
      return Walk.Done;
    }
    ctx.unknown(name);
  });
  // Only content that holds nothing at all gives way to the answer: text a tracked change deleted or a run hides is still text.
  if (ctx.seen === seen && answer && !ctx.inInstruction) addText(st, answer, st.baseR);
  ctx.leave();
}

// ── Runs ────────────────────────────────────────────────────────────────────

/** Steps over an element that is not shown, keeping the fields it opens and closes. */
function fieldMarksIn(st: St): void {
  // A form field that ends inside a deletion still has its answer, said where it ends.
  fieldMarksOf(st.ctx, st.sc, (answer) => addText(st, answer, st.baseR));
}

function readRun(st: St): void {
  readRunBody(st, { eff: st.baseR });
}

function readRunBody(st: St, rs: RunState): void {
  eachChild(st.sc, (name) => runChild(st, rs, name));
  // A reference waits for its mark through its own run and the next one; with none by then it keeps the usual star.
  const wait = st.pending;
  if (wait && wait.age++ >= 1) st.pending = undefined;
}

/** The longest mark a note may carry of its own. */
const MARK_MAX = 10;
/** The symbols of a mark a word is glued to. Before a figure only a star or a dagger is one: `#1` and `\u00a75` are read whole. */
const GLUED_MARK = new RegExp(`^\\s*(?:([*\u2020\u2021]{1,${MARK_MAX}})(?=[\\p{L}\\p{N}])|([*\u2020\u2021\u00a7\u00b6#]{1,${MARK_MAX}})(?=\\p{L}))`, "u");
/** A mark told apart by a number, `*1` or `\u20202`: whole only when raised, for in plain text the figure may be the sentence's. */
const NUMBERED_MARK = /^\s*[*\u2020\u2021]+\p{N}+(?!\S)/u;
const WORD_MARK = new RegExp(`^\\s*(\\S{1,${MARK_MAX}})(?!\\S)`);
const SYMBOL_MARK = /^[*\u2020\u2021\u00a7\u00b6#]+$/;

/**
 * The mark a note carries of its own, taken from the head of the text that follows its reference: a short word (`*`, `Appendix-9`), or the
 * symbols a word is glued to (`*The price`), unless the run in the look `eff` raises a numbered mark (`*1`). Everything after it is text. A
 * first word that is longer is no mark: the note keeps its star, and all of the text stays.
 */
function splitMark(text: string, eff: RProps): { mark: string; rest: string } {
  const numbered = eff.v === "sup" && NUMBERED_MARK.test(text);
  const own = (numbered ? null : GLUED_MARK.exec(text)) ?? WORD_MARK.exec(text);
  return own ? { mark: own[1] ?? own[2], rest: text.slice(own[0].length) } : { mark: "", rest: text };
}

/**
 * Whether the note still waits for its mark when a run in the look `eff` offers one. In the reference's own run whatever comes is the
 * mark. In the next run only what looks like a mark is one, raised text or a mark symbol: a file may say that a mark follows and hold
 * none, and the next words are then the sentence going on.
 */
function takesMark(st: St, mark: string, eff: RProps): boolean {
  if (!st.pending) return false;
  if (st.pending.age === 0 || eff.v === "sup" || SYMBOL_MARK.test(mark)) return true;
  st.pending = undefined;
  return false;
}

/** Gives the note waiting for its mark the mark, and spends the characters of it from the document. */
function markNote(st: St, mark: string): void {
  const wait = st.pending;
  st.pending = undefined;
  if (!wait) return;
  st.ctx.spend(mark.length);
  wait.item.label = mark || "*";
  st.ctx.setNoteLabel(wait.kind, wait.id, wait.item.label);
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
  if (shows && /\S/.test(text)) {
    st.visible = true;
    st.ctx.seen++;
  }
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
      const preserve = sc.attr("xml:space") === "preserve";
      const raw = sc.text();
      // Text a run hides is not shown and is held.
      if (!show()) {
        if (/\S/.test(raw)) ctx.seen++;
        return;
      }
      const text = keep(ctx, preserve ? raw : trimXml(raw));
      // The text after a reference that carries its own mark begins with the mark.
      if (st.pending) {
        const { mark, rest } = splitMark(text, rs.eff);
        if (takesMark(st, mark, rs.eff)) {
          markNote(st, mark);
          if (mark || /\S/.test(rest)) addText(st, rest, rs.eff);
          return;
        }
      }
      addText(st, text, rs.eff);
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
      // A mark sits beside its reference, never on the next page.
      if (type === "page") {
        st.pending = undefined;
        breakPage(st);
      }
      else addText(st, "\n", rs.eff);
      return;
    }
    case "w:footnoteReference":
    case "w:endnoteReference": {
      if (!show()) {
        ctx.seen++;
        return;
      }
      const kind: NoteKind = name === "w:footnoteReference" ? "footnote" : "endnote";
      const id = sc.attr("w:id");
      const flag = sc.attr("w:customMarkFollows");
      const custom = flag === "1" || flag === "true" || flag === "on";
      const note = id === undefined ? undefined : ctx.noteNumber(kind, id, custom);
      if (!note || !id) return;
      // A note with a mark of its own is not counted: its mark is the text that follows, and until it comes the note has a star.
      const item = { k: "fn" as const, n: note.n, label: custom ? "*" : note.label, ...(note.first ? { first: true as const } : {}) };
      if (custom) {
        ctx.setNoteLabel(kind, id, "*");
        st.pending = { kind, id, item, age: 0 };
      }
      put(st, item);
      return;
    }
    case "w:fldChar": {
      const type = sc.attr("w:fldCharType");
      // A legacy form field keeps its answer in its data, not in a result: a ticked box has no text to show.
      const answer = type === "begin" && show() ? readFormData(sc) : undefined;
      const ended = fieldChar(ctx, type);
      // The answer is shown when the field's result shows nothing (a result that says it is the answer is not said twice).
      if (answer) {
        const field = ctx.fields[ctx.fields.length - 1];
        if (field && ctx.fieldOverflow === 0) field.answer = answer;
      }
      if (ended?.answer && ctx.seen === ended.seen) addText(st, ended.answer, rs.eff);
      return type === "begin" ? Walk.Done : undefined;
    }
    case "w:sym":
      ctx.seen++;
      if (show()) {
        const symbol = symbolText(sc.attr("w:font"), sc.attr("w:char"));
        // A symbol after a reference that carries its own mark is the mark.
        if (takesMark(st, symbol, rs.eff)) markNote(st, symbol);
        else addText(st, symbol, rs.eff);
      }
      return;
    case "w:instrText": {
      const field = ctx.fields[ctx.fields.length - 1];
      if (!field || field.phase !== "instr" || ctx.fieldOverflow > 0 || field.instr.length >= DOC_PREVIEW_MAX_INSTR) return;
      field.instr += unescapeUpTo(sc.text(), DOC_PREVIEW_MAX_INSTR - field.instr.length);
      return;
    }
    case "w:drawing":
    case "w:pict":
      ctx.seen++;
      if (show()) readDrawing(st, readBlocks);
      return Walk.Done;
    case "w:object":
    case "w:control":
      ctx.seen++;
      if (show()) put(st, { k: "ph", what: "object" });
      return;
    case "w:contentPart":
      ctx.seen++;
      if (show()) put(st, { k: "ph", what: "ink" });
      return;
    case "m:oMath":
    case "m:oMathPara":
      ctx.seen++;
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
    default:
      ctx.unknown(name);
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
