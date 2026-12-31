// Fields and the controls of a form: a field's begin, separate and end marks, the instruction that is never shown, and the answers a
// form holds that a result may not carry (a ticked box, a chosen entry). Read apart from the body so that neither imports the other.
import { safeLink } from "../filePreview/safeLink";
import { unescapeUpTo } from "../filePreview/unescape";
import type { Ctx, Field } from "./context";
import { PREVIEW_MAX_ALT, PREVIEW_MAX_HREF } from "../filePreview/limits";
import { DOC_PREVIEW_MAX_FIELD_DEPTH, DOC_PREVIEW_MAX_FORM_ENTRIES, DOC_PREVIEW_MAX_INSTR } from "./limits";
import { eachChild, intAttr, isOn, Walk } from "../filePreview/walk";
import { symbolText } from "./symbols";
import type { Scanner } from "../filePreview/xml";

export const BOX_CHECKED = "\u2612";
export const BOX_EMPTY = "\u2610";

/**
 * Fields that show nothing on purpose, whatever their instruction says: index and table-of-contents markers, values a document keeps
 * for itself, the data of a form field (read apart: its answer is shown), and the frame of a drawing. Any other field that ends with
 * no result has an instruction that is the only place its text lives (an equation, a button's label), and the page says it is left out.
 */
const SILENT_FIELDS = new Set(["TC", "TCA", "XE", "TA", "RD", "SET", "ASK", "PRIVATE", "BOOKMARK", "FORMTEXT", "FORMCHECKBOX", "FORMDROPDOWN", "SHAPE", "ADDIN", "HYPERLINK"]);

/** Notes that a field ended: with no result, and an instruction a person would have read, the document holds text the page cannot show. */
function ended(ctx: Ctx, field: Field): void {
  if (ctx.seen !== field.seen) return;
  const code = /^\s*([A-Za-z][A-Za-z0-9_.]*)/.exec(field.instr)?.[1];
  if (code && !SILENT_FIELDS.has(code.toUpperCase())) ctx.omit();
}

/**
 * A field's begin, separate and end marks: the instruction is never shown, the result is. A field that has just ended is returned, so
 * that a form field's answer is shown when its result showed nothing.
 */
export function fieldChar(ctx: Ctx, type: string | undefined): Field | undefined {
  if (type === "begin") {
    if (ctx.fields.length >= DOC_PREVIEW_MAX_FIELD_DEPTH) {
      // A field this deep is counted, not kept: what is inside it is not shown, and the document says so.
      ctx.fieldOverflow++;
      ctx.cut = true;
    } else ctx.fields.push({ phase: "instr", instr: "", seen: ctx.seen });
  } else if (type === "separate") {
    const field = ctx.fields[ctx.fields.length - 1];
    if (field && ctx.fieldOverflow === 0) {
      field.phase = "result";
      field.href = linkOfInstruction(field.instr);
      field.seen = ctx.seen;
    }
  } else if (type === "end") {
    if (ctx.fieldOverflow > 0) ctx.fieldOverflow--;
    else {
      const field = ctx.fields.pop();
      if (field) ended(ctx, field);
      return field;
    }
  }
  return undefined;
}

/** A field written as one element (`w:fldSimple`) ends the same way: `seen` is what `ctx.seen` stood at before its content. */
export function simpleFieldEnded(ctx: Ctx, instr: string, seen: number): void {
  ended(ctx, { phase: "result", instr, seen });
}

/** The address a HYPERLINK field names, when it is one a person may be sent to. */
export function linkOfInstruction(instr: string): string | undefined {
  const url = /^\s*HYPERLINK\s+"([^"]*)"/i.exec(instr.slice(0, DOC_PREVIEW_MAX_INSTR))?.[1];
  return url === undefined || url.length > PREVIEW_MAX_HREF ? undefined : safeLink(url);
}

/** Steps over the element the scanner has just opened, keeping the fields it opens and closes. */
export function fieldMarksOf(ctx: Ctx, sc: Scanner, answered?: (answer: string) => void): void {
  if (sc.empty) return;
  const target = sc.depth - 1;
  while (sc.depth > target) {
    if (!sc.next()) return;
    if (sc.type !== 1) continue;
    switch (sc.name) {
      case "w:fldChar": {
        const ended = fieldChar(ctx, sc.attr("w:fldCharType"));
        // A form field with no result shows its answer, wherever it ends.
        if (ended?.answer && ctx.seen === ended.seen) answered?.(ended.answer);
        break;
      }
      // What a tracked change deleted shows nothing and still holds what it held.
      case "w:delText":
      case "w:t":
        if (/\S/.test(sc.text())) ctx.seen++;
        break;
      case "w:drawing":
      case "w:pict":
      case "w:object":
      case "w:sym":
      case "m:oMath":
        ctx.seen++;
        break;
    }
  }
}

/** A field's instruction ends with its paragraph: one that has not reached its `separate` by then never will in a file Word wrote, and left open it would hide the rest of the document. A field in its result goes on across paragraphs. */
export function closeInstructions(ctx: Ctx): Field[] {
  const closed: Field[] = [];
  while (ctx.fields.length && ctx.fields[ctx.fields.length - 1].phase === "instr") {
    const field = ctx.fields.pop()!;
    ended(ctx, field);
    closed.push(field);
  }
  ctx.fieldOverflow = 0;
  return closed;
}

/**
 * The answer a legacy form field's data holds, read from the `w:fldChar` the scanner has just opened: a check box is its box, ticked
 * or empty, and a drop-down is the entry it shows. A check box has `w:checked` once it has been answered, and `w:default` before;
 * a drop-down has `w:result` (an index) once it has been, and `w:default` before; the first entry shows when neither says. A text field has no
 * answer here: what was typed is its result, and its default is only what a reset would write.
 */
export function readFormData(sc: Scanner): string | undefined {
  let answer: string | undefined;
  eachChild(sc, (name) => {
    if (name !== "w:ffData") return;
    eachChild(sc, (kind) => {
      if (kind === "w:checkBox") {
        let ticked = false;
        eachChild(sc, (n) => {
          if (n === "w:default") ticked = isOn(sc.attr("w:val"));
          else if (n === "w:checked") ticked = isOn(sc.attr("w:val"));
        });
        answer = ticked ? BOX_CHECKED : BOX_EMPTY;
        return Walk.Done;
      }
      if (kind === "w:ddList") {
        let chosen = 0;
        let result: number | undefined;
        const entries: string[] = [];
        eachChild(sc, (n) => {
          if (n === "w:default") chosen = intAttr(sc.attr("w:val"), 0, 1_000_000, 0) ?? 0;
          else if (n === "w:result") result = intAttr(sc.attr("w:val"), 0, 1_000_000);
          else if (n === "w:listEntry" && entries.length < DOC_PREVIEW_MAX_FORM_ENTRIES) entries.push(unescapeUpTo(sc.attr("w:val") ?? "", PREVIEW_MAX_ALT));
        });
        answer = entries[result ?? chosen];
        return Walk.Done;
      }
    });
    return Walk.Done;
  });
  return answer;
}

/**
 * What a content control shows when its own content holds nothing: a check box its state (in the glyph the control names, or the
 * ticked and empty box), a drop-down or combo box the entry its last value names. Read from the `w:sdtPr` the scanner has just opened.
 */
export function readControlAnswer(sc: Scanner): string | undefined {
  let answer: string | undefined;
  eachChild(sc, (name) => {
    if (name === "w14:checkbox") {
      let ticked = false;
      const glyph: { on?: string; off?: string } = {};
      const of = (hex: string | undefined, font: string | undefined) => (hex ? symbolText(font, hex) : undefined);
      eachChild(sc, (n) => {
        if (n === "w14:checked") ticked = isOn(sc.attr("w14:val"));
        else if (n === "w14:checkedState") glyph.on = of(sc.attr("w14:val"), sc.attr("w14:font"));
        else if (n === "w14:uncheckedState") glyph.off = of(sc.attr("w14:val"), sc.attr("w14:font"));
      });
      answer = ticked ? (glyph.on ?? BOX_CHECKED) : (glyph.off ?? BOX_EMPTY);
      return Walk.Done;
    }
    if (name === "w:dropDownList" || name === "w:comboBox") {
      const last = sc.attr("w:lastValue");
      eachChild(sc, (n) => {
        if (n !== "w:listItem" || answer !== undefined || last === undefined) return;
        const value = sc.attr("w:value") ?? sc.attr("w:displayText");
        if (value === last) answer = unescapeUpTo(sc.attr("w:displayText") ?? value ?? "", PREVIEW_MAX_ALT);
      });
      return Walk.Done;
    }
  });
  return answer;
}
