// The numbers of a document's lists, worked out the way Word works them out: a
// list is a numbering definition (its formats per level) and a counter per
// level, shared by every use of that definition. A paragraph at a level counts
// up its level and starts the deeper levels over. The reader asks for each list
// paragraph's label in document order, so the counters only ever move forward.
import { unescapeUpTo } from "../filePreview/unescape";
import { DOC_PREVIEW_MAX_LIST_LEVEL, DOC_PREVIEW_MAX_NUMBERINGS } from "./limits";
import { eachChild, intAttr, isOn, Walk } from "../filePreview/walk";
import type { ListInfo } from "./model";
import type { Scanner } from "../filePreview/xml";

/**
 * One level of a list. `restart` is `w:lvlRestart`: the level (counted from 1) after which this one starts over, 0 for never; none
 * says it starts over after any level above it. `legal` is `w:isLgl`: the numbers of the levels above it are shown in decimal.
 */
type Level = { start: number; fmt: string; text: string; restart?: number; legal?: boolean };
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

/** One `w:lvl`: its level (`w:ilvl`) and what it says. */
function readLvl(sc: Scanner, fallbackAt: number): { at: number; level: Level } {
  const at = intAttr(sc.attr("w:ilvl"), 0, DOC_PREVIEW_MAX_LIST_LEVEL, fallbackAt) ?? 0;
  const level: Level = { start: 1, fmt: "decimal", text: "" };
  eachChild(sc, (n) => {
    if (n === "w:start") level.start = intAttr(sc.attr("w:val"), 0, MAX_COUNT, 1) ?? 1;
    else if (n === "w:numFmt") level.fmt = (sc.attr("w:val") ?? "decimal").slice(0, 40);
    else if (n === "w:lvlText") level.text = unescapeUpTo(sc.attr("w:val") ?? "", 64);
    else if (n === "w:lvlRestart") level.restart = intAttr(sc.attr("w:val"), 0, DOC_PREVIEW_MAX_LIST_LEVEL + 1);
    else if (n === "w:isLgl") level.legal = isOn(sc.attr("w:val"));
  });
  return { at, level };
}

type Abstract = { levels: Level[]; /** The numbering style this definition is (`w:styleLink`), and the one it only points at (`w:numStyleLink`). */ link?: string; useLink?: string };
type Num = { abstract: number; start: Map<number, number>; levels: Map<number, Level> };

/** Whether a level starts over when a paragraph at level `used` is met (counted from 0): `w:lvlRestart` names a level above it, counted from 1. */
function restartsAfter(level: Level | undefined, used: number, deeper: number): boolean {
  const k = level?.restart;
  if (k === undefined || k > deeper) return true;
  return k !== 0 && used <= k - 1;
}

export class Numbering {
  private abstracts = new Map<number, Abstract>();
  private nums = new Map<number, Num>();
  private counters = new Map<number, Array<number | undefined>>();
  /** What `definition` answered for each id, a miss too, so a paragraph never rescans the definitions; and the definition each numbering style link names. */
  private resolved = new Map<number, { id: number; levels: Level[] } | null>();
  private byLink: Map<string, number> | undefined;
  private overridden = new Set<string>();
  /** A definition or instance was left out for want of room. */
  private over = false;
  /** A paragraph asked for a list that was left out for want of room: the document is not all there. */
  lost = false;

  /** Reads the numbering part; the scanner is at its start. */
  static read(sc: Scanner): Numbering {
    const numbering = new Numbering();
    while (sc.next()) {
      if (sc.type !== 1) continue;
      if (sc.name === "w:abstractNum") {
        const id = intAttr(sc.attr("w:abstractNumId"), 0, MAX_COUNT);
        const abstract: Abstract = { levels: [] };
        eachChild(sc, (name) => {
          if (name === "w:lvl") {
            const { at, level } = readLvl(sc, abstract.levels.length);
            abstract.levels[at] = level;
            return Walk.Done;
          }
          if (name === "w:styleLink") abstract.link = sc.attr("w:val");
          else if (name === "w:numStyleLink") abstract.useLink = sc.attr("w:val");
        });
        if (id !== undefined && !numbering.abstracts.has(id)) {
          if (numbering.abstracts.size < DOC_PREVIEW_MAX_NUMBERINGS) numbering.abstracts.set(id, abstract);
          else numbering.over = true;
        }
      } else if (sc.name === "w:num") {
        const id = intAttr(sc.attr("w:numId"), 0, MAX_COUNT);
        const num: Num = { abstract: -1, start: new Map(), levels: new Map() };
        eachChild(sc, (name) => {
          if (name === "w:abstractNumId") num.abstract = intAttr(sc.attr("w:val"), 0, MAX_COUNT, -1) ?? -1;
          else if (name === "w:lvlOverride") {
            const at = intAttr(sc.attr("w:ilvl"), 0, DOC_PREVIEW_MAX_LIST_LEVEL);
            eachChild(sc, (n) => {
              if (n === "w:startOverride") {
                const start = intAttr(sc.attr("w:val"), 0, MAX_COUNT);
                if (at !== undefined && start !== undefined) num.start.set(at, start);
              } else if (n === "w:lvl") {
                // An override may carry a whole level of its own.
                const got = readLvl(sc, at ?? 0);
                num.levels.set(got.at, got.level);
                return Walk.Done;
              }
            });
            return Walk.Done;
          }
        });
        if (id !== undefined && !numbering.nums.has(id)) {
          if (numbering.nums.size < DOC_PREVIEW_MAX_NUMBERINGS) numbering.nums.set(id, num);
          else numbering.over = true;
        }
      }
    }
    return numbering;
  }

  /** The definition a list uses and the id its counters are kept under: one that only points at a numbering style (`w:numStyleLink`) takes the levels of the definition that is that style. */
  private definition(id: number): { id: number; levels: Level[] } | undefined {
    const known = this.resolved.get(id);
    if (known !== undefined) return known ?? undefined;
    const found = this.resolveDefinition(id);
    this.resolved.set(id, found ?? null);
    return found;
  }

  private resolveDefinition(id: number): { id: number; levels: Level[] } | undefined {
    const abstract = this.abstracts.get(id);
    if (!abstract) return undefined;
    if (!abstract.levels.length && abstract.useLink) {
      // One pass over the definitions for all the links of the document, the first definition with levels winning each.
      if (!this.byLink) {
        this.byLink = new Map();
        for (const [other, candidate] of this.abstracts) if (candidate.link && candidate.levels.length && !this.byLink.has(candidate.link)) this.byLink.set(candidate.link, other);
      }
      const other = this.byLink.get(abstract.useLink);
      if (other !== undefined) return { id: other, levels: this.abstracts.get(other)!.levels };
    }
    return { id, levels: abstract.levels };
  }

  /** What the next paragraph of list `numId` at `level` is numbered. Undefined for a list the file does not define: the paragraph is plain text. */
  next(numId: number, level: number): ListInfo | undefined {
    const num = this.nums.get(numId);
    const found = num && this.definition(num.abstract);
    if (!num || !found) {
      if (this.over) this.lost = true;
      return undefined;
    }
    const { levels } = found;
    const at = Math.min(level, DOC_PREVIEW_MAX_LIST_LEVEL);
    const levelOf = (l: number): Level | undefined => num.levels.get(l) ?? levels[l];
    const def: Level = levelOf(at) ?? { start: 1, fmt: "decimal", text: `%${at + 1}.` };
    let counters = this.counters.get(found.id);
    if (!counters) this.counters.set(found.id, (counters = Array.from({ length: LEVELS }, () => undefined)));
    // A list that starts over at a number of its own does so the first time a paragraph uses it.
    const key = `${numId}:${at}`;
    const over = num.start.get(at);
    if (over !== undefined && !this.overridden.has(key)) {
      this.overridden.add(key);
      counters[at] = over - 1;
    }
    // Any item, a bullet too, starts the deeper levels over, unless a level says it starts over only after one of the levels above it.
    for (let deeper = at + 1; deeper < LEVELS; deeper++) if (restartsAfter(levelOf(deeper), at, deeper)) counters[deeper] = undefined;
    if (def.fmt === "bullet") return { ordered: false, level: at, label: bulletOf(def.text, at) };
    counters[at] = counters[at] === undefined ? def.start : Math.min(MAX_COUNT, counters[at]! + 1);
    const label = def.text.replace(/%([1-9])/g, (_m, d: string) => {
      const l = Number(d) - 1;
      const lv = levelOf(l);
      const fmt = lv?.fmt ?? "decimal";
      return formatNumber(counters![l] ?? lv?.start ?? 1, def.legal && fmt !== "none" && fmt !== "decimalZero" ? "decimal" : fmt);
    });
    return { ordered: true, level: at, label };
  }
}
