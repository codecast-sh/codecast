// The numbers of a document's lists, worked out the way Word works them out: a
// list is a numbering definition (its formats per level) and a counter per
// level, shared by every use of that definition. A paragraph at a level counts
// up its level and starts the deeper levels over. The reader asks for each list
// paragraph's label in document order, so the counters only ever move forward.
import { unescapeUpTo } from "../filePreview/unescape";
import { DOC_PREVIEW_MAX_LIST_LEVEL, DOC_PREVIEW_MAX_NUMBERINGS } from "./limits";
import { eachChild, intAttr, Walk } from "./props";
import type { ListInfo } from "./model";
import type { Scanner } from "./xml";

type Level = { start: number; fmt: string; text: string };
const LEVELS = DOC_PREVIEW_MAX_LIST_LEVEL + 1;
const MAX_COUNT = 1_000_000;
const BULLETS = ["•", "◦", "▪"];

const ROMAN: Array<[number, string]> = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];

/** A number as a list shows it. A format this does not know (the East Asian counting systems, spelled-out numbers) shows plain digits. */
export function formatNumber(n: number, fmt: string): string {
  switch (fmt) {
    case "none": return "";
    case "decimalZero": return n < 10 ? `0${n}` : String(n);
    case "upperRoman":
    case "lowerRoman": {
      if (n < 1 || n > 3999) return String(n);
      let left = n;
      let out = "";
      for (const [value, symbol] of ROMAN) while (left >= value) { out += symbol; left -= value; }
      return fmt === "upperRoman" ? out.toUpperCase() : out;
    }
    case "upperLetter":
    case "lowerLetter": {
      // Word counts a, b ... z, aa, bb ... zz, aaa: a letter repeated.
      const repeat = Math.floor((n - 1) / 26) + 1;
      if (n < 1 || repeat > 3) return String(n);
      const letter = String.fromCharCode(97 + ((n - 1) % 26)).repeat(repeat);
      return fmt === "upperLetter" ? letter.toUpperCase() : letter;
    }
    case "ordinal": {
      const tens = n % 100;
      const suffix = tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
      return `${n}${suffix}`;
    }
    default: return String(n);
  }
}

/** The mark of a bullet level. Word writes bullets as one character of a symbol font, which the page has no font for. */
function bulletOf(text: string, level: number): string {
  const c = text.codePointAt(0) ?? 0;
  if (text === "" || (c >= 0xe000 && c <= 0xf8ff)) return BULLETS[level % BULLETS.length];
  if (text === "o") return "◦";
  if (text === "§") return "▪";
  return text.slice(0, 4);
}

export class Numbering {
  private abstracts = new Map<number, Level[]>();
  private nums = new Map<number, { abstract: number; start: Map<number, number> }>();
  private counters = new Map<number, Array<number | undefined>>();
  private overridden = new Set<string>();

  /** Reads the numbering part; the scanner is at its start. */
  static read(sc: Scanner): Numbering {
    const numbering = new Numbering();
    while (sc.next()) {
      if (sc.type !== 1) continue;
      if (sc.name === "w:abstractNum") {
        const id = intAttr(sc.attr("w:abstractNumId"), 0, MAX_COUNT);
        const levels: Level[] = [];
        eachChild(sc, (name) => {
          if (name !== "w:lvl") return;
          const at = intAttr(sc.attr("w:ilvl"), 0, DOC_PREVIEW_MAX_LIST_LEVEL, levels.length) ?? 0;
          const level: Level = { start: 1, fmt: "decimal", text: "" };
          eachChild(sc, (n) => {
            if (n === "w:start") level.start = intAttr(sc.attr("w:val"), 0, MAX_COUNT, 1) ?? 1;
            else if (n === "w:numFmt") level.fmt = (sc.attr("w:val") ?? "decimal").slice(0, 40);
            else if (n === "w:lvlText") level.text = unescapeUpTo(sc.attr("w:val") ?? "", 64);
          });
          levels[at] = level;
          return Walk.Done;
        });
        if (id !== undefined && numbering.abstracts.size < DOC_PREVIEW_MAX_NUMBERINGS && !numbering.abstracts.has(id)) numbering.abstracts.set(id, levels);
      } else if (sc.name === "w:num") {
        const id = intAttr(sc.attr("w:numId"), 0, MAX_COUNT);
        const num = { abstract: -1, start: new Map<number, number>() };
        eachChild(sc, (name) => {
          if (name === "w:abstractNumId") num.abstract = intAttr(sc.attr("w:val"), 0, MAX_COUNT, -1) ?? -1;
          else if (name === "w:lvlOverride") {
            const at = intAttr(sc.attr("w:ilvl"), 0, DOC_PREVIEW_MAX_LIST_LEVEL);
            eachChild(sc, (n) => {
              const start = n === "w:startOverride" ? intAttr(sc.attr("w:val"), 0, MAX_COUNT) : undefined;
              if (at !== undefined && start !== undefined) num.start.set(at, start);
            });
            return Walk.Done;
          }
        });
        if (id !== undefined && numbering.nums.size < DOC_PREVIEW_MAX_NUMBERINGS && !numbering.nums.has(id)) numbering.nums.set(id, num);
      }
    }
    return numbering;
  }

  /** What the next paragraph of list `numId` at `level` is numbered. Undefined for a list the file does not define: the paragraph is plain text. */
  next(numId: number, level: number): ListInfo | undefined {
    const num = this.nums.get(numId);
    const levels = num && this.abstracts.get(num.abstract);
    if (!num || !levels) return undefined;
    const at = Math.min(level, DOC_PREVIEW_MAX_LIST_LEVEL);
    const def: Level = levels[at] ?? { start: 1, fmt: "decimal", text: `%${at + 1}.` };
    let counters = this.counters.get(num.abstract);
    if (!counters) this.counters.set(num.abstract, (counters = Array.from({ length: LEVELS }, () => undefined)));
    // A list that starts over at a number of its own does so the first time a paragraph uses it.
    const key = `${numId}:${at}`;
    const over = num.start.get(at);
    if (over !== undefined && !this.overridden.has(key)) {
      this.overridden.add(key);
      counters[at] = over - 1;
    }
    if (def.fmt === "bullet") return { ordered: false, level: at, label: bulletOf(def.text, at) };
    counters[at] = counters[at] === undefined ? def.start : Math.min(MAX_COUNT, counters[at]! + 1);
    for (let deeper = at + 1; deeper < LEVELS; deeper++) counters[deeper] = undefined;
    const label = def.text.replace(/%([1-9])/g, (_m, d: string) => {
      const l = Number(d) - 1;
      const lv = levels[l];
      return formatNumber(counters![l] ?? lv?.start ?? 1, lv?.fmt ?? "decimal");
    });
    return { ordered: true, level: at, label };
  }
}
