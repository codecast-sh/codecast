// What a document holds outside its body that the page does not show (headers, footers, comments), and the settings the body is read
// by (the format notes are numbered in). Each side part is scanned only to learn whether it holds anything a person would miss.
import { unescapeUpTo } from "../filePreview/unescape";
import type { NoteKind } from "./context";
import { DOC_PREVIEW_MAX_INSTR } from "./limits";
import type { Scanner } from "../filePreview/xml";

/** A field whose result is a number the page itself would show: a header holding only it has nothing a person would miss. */
const PAGE_FIELD = /^\s*(PAGE|NUMPAGES|SECTIONPAGES|SECTION)\b/i;

/**
 * Whether a header, footer or comments part holds anything: words, a picture, a symbol or an object, or (for comments) a comment. The
 * number of the page does not count, nor do blanks. The scanner is at the start of the part; a part that runs out of its budget or is
 * damaged throws, and the caller counts that as holding something.
 */
export function holdsContent(sc: Scanner, comments: boolean): boolean {
  /** Open complex fields: its phase and whether it gives a page number. */
  const stack: Array<{ phase: "instr" | "result"; instr: string; page: boolean }> = [];
  while (sc.next()) {
    if (sc.type !== 1) continue;
    switch (sc.name) {
      case "w:comment":
        if (comments) return true;
        break;
      // A picture, an object, a symbol, an equation, and the data of a form field or a control (a tick box, a list), are content with no text in it.
      case "w:drawing":
      case "w:pict":
      case "w:object":
      case "w:sym":
      case "m:oMath":
      case "m:oMathPara":
      case "w:ffData":
      case "w14:checkbox":
      case "w:dropDownList":
      case "w:comboBox":
        return true;
      case "w:fldSimple":
        // A page number is skipped with the result it shows.
        if (PAGE_FIELD.test(sc.attr("w:instr") ?? "")) sc.skip();
        break;
      case "w:fldChar": {
        const type = sc.attr("w:fldCharType");
        if (type === "begin") stack.push({ phase: "instr", instr: "", page: false });
        else if (type === "separate") {
          const top = stack[stack.length - 1];
          if (top) {
            top.phase = "result";
            top.page = PAGE_FIELD.test(top.instr);
          }
        } else if (type === "end") stack.pop();
        break;
      }
      case "w:instrText": {
        const top = stack[stack.length - 1];
        if (top && top.phase === "instr" && top.instr.length < DOC_PREVIEW_MAX_INSTR) top.instr += unescapeUpTo(sc.text(), DOC_PREVIEW_MAX_INSTR - top.instr.length);
        break;
      }
      case "w:t":
        if (!stack.some((f) => f.phase === "instr" || f.page) && /\S/.test(sc.text())) return true;
        break;
    }
  }
  // A part that stops with tags still open was cut off: what is missing may be anything.
  return sc.depth !== 0;
}

/** The format each kind of note is numbered in, when the settings of the document say (a section may say otherwise: that is not read). */
export function readNoteFormats(sc: Scanner): Partial<Record<NoteKind, string>> {
  const got: Partial<Record<NoteKind, string>> = {};
  let kind: NoteKind | undefined;
  while (sc.next()) {
    if (sc.type === 1) {
      if (sc.name === "w:footnotePr") kind = sc.empty ? undefined : "footnote";
      else if (sc.name === "w:endnotePr") kind = sc.empty ? undefined : "endnote";
      else if (sc.name === "w:numFmt" && kind) {
        const fmt = sc.attr("w:val");
        if (fmt && fmt.length <= 32) got[kind] = fmt;
      }
    } else if (sc.name === "w:footnotePr" || sc.name === "w:endnotePr") kind = undefined;
  }
  return got;
}
