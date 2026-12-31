// The text of a shape or a table cell: paragraphs with their level, bullets, numbering, spacing and runs,
// every property inherited down the chain PowerPoint uses (the presentation's default style, the master's
// style for the kind of shape, the master's and layout's placeholder, the shape's own list style, then the
// paragraph's and the run's own properties). Text is cut before it is unescaped, and every thing a paragraph
// keeps goes through the spending door (spend.ts).
import { safeLink } from "../filePreview/safeLink";
import { unescapeUpTo } from "../filePreview/unescape";
import { eachChild, intAttr, Walk } from "../filePreview/walk";
import type { Rel } from "../filePreview/parts";
import { PREVIEW_MAX_HREF } from "../filePreview/limits";
import type { Scanner } from "../filePreview/xml";
import { fitTicks, ticksOf, wordAfter } from "../docPreview/layout";
import { cssColor, type ColorSpec, type Palette } from "./color";
import { DECK_MAX_LEVEL, DECK_MAX_PARA_RUNS, DECK_MAX_RUN_CHARS, DECK_MAX_SHAPE_PARAS } from "./limits";
import type { Bullet, Para, Run, TextBody } from "./model";
import type { Spend } from "./spend";
import { effective, mergeLvl, newStyle, readListStyle, readPPr, readRPr, type Lvl, type Style } from "./textStyle";
import { faceOf, type Theme } from "./theme";
import type { Units } from "./weight";

/** What a text body inherits for its box. */
export type BodyProps = { vert?: 90 | 270 | "ea"; anchor?: "t" | "c" | "b"; ins?: Array<number | undefined>; wrap?: boolean; scale?: number; lnRed?: number };

export type TextEnv = {
  spend: Spend;
  pal: Palette;
  theme: Theme;
  rels: Map<string, Rel>;
  /** The styles that apply to the shape, weakest first, before its own list style. */
  chain: Style[];
  body: BodyProps;
  /** The number of the slide, which its title says where it has a slide number field. */
  number?: number;
  /** What the text of this shape, row or part may still take, in units of drawing: text past it is cut. */
  units: Units;
};

const INSET = [91_440, 45_720, 91_440, 45_720];

/** Reads the `a:bodyPr` the scanner has just opened over `into`. */
export function readBodyPr(sc: Scanner, into: BodyProps): void {
  const a = sc.attr("anchor");
  if (a !== undefined) into.anchor = a === "ctr" ? "c" : a === "b" ? "b" : "t";
  const ins = into.ins ? [...into.ins] : [];
  ["lIns", "tIns", "rIns", "bIns"].forEach((n, i) => {
    const v = intAttr(sc.attr(n), 0, 20_000_000);
    if (v !== undefined) ins[i] = v;
  });
  into.ins = ins;
  // Text that runs top to bottom: `vert` turns it a quarter and `vert270` the other way, every character on its side. `eaVert` runs
  // down with East Asian characters upright, and `mongolianVert` and `wordArtVert` are drawn the same way (the page has no
  // Mongolian script direction and no stacked letters). Anything else is across.
  const vert = sc.attr("vert");
  if (vert !== undefined) into.vert = vert === "vert" ? 90 : vert === "vert270" ? 270 : vert === "eaVert" || vert === "mongolianVert" || vert === "wordArtVert" ? "ea" : undefined;
  const wrap = sc.attr("wrap");
  if (wrap !== undefined) into.wrap = wrap !== "none";
  eachChild(sc, (name) => {
    if (name === "a:normAutofit") {
      const scale = intAttr(sc.attr("fontScale"), 10_000, 100_000);
      const red = intAttr(sc.attr("lnSpcReduction"), 0, 100_000);
      if (scale !== undefined) into.scale = scale / 100_000;
      if (red !== undefined) into.lnRed = red / 100_000;
    } else if (name === "a:noAutofit" || name === "a:spAutoFit") {
      into.scale = undefined;
      into.lnRed = undefined;
    }
  });
}

// ── Bullets ────────────────────────────────────────────────────────────────

/** What a symbol font's character stands for. A deck written in Wingdings or Symbol names its bullets by a code in a font the page does not have. */
const SYMBOLS: Record<string, string> = { "\u00a7": "▪", "\u00d8": "➢", "\u00fc": "✓", q: "❑", v: "❖", "\u00a8": "▫", l: "●", n: "■", "\u00b7": "•", "\uf0a7": "▪", "\uf0d8": "➢", "\uf0fc": "✓", "\uf0b7": "•", "\uf0a8": "▫", "\uf076": "❖" };

function bulletChar(ch: string, font: string | undefined): string {
  if (font && /^(wingdings|symbol|webdings)/i.test(font)) return Object.hasOwn(SYMBOLS, ch) ? SYMBOLS[ch] : "•";
  const code = ch.codePointAt(0) ?? 0;
  // A private-use character is a code in some symbol font.
  return code >= 0xe000 && code <= 0xf8ff ? (Object.hasOwn(SYMBOLS, ch) ? SYMBOLS[ch] : "•") : ch;
}

const ROMAN: Array<[number, string]> = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];

/** The label a numbered paragraph shows: `type` is the file's (`arabicPeriod`, `romanLcPeriod`, `alphaUcParenR`...). */
export function numberLabel(type: string, n: number): string {
  const upper = /Uc/.test(type);
  const style = /^roman/.test(type) ? "roman" : /^alpha/.test(type) ? "alpha" : "arabic";
  let core = String(n);
  if (style === "roman" && n >= 1 && n < 4000) {
    let left = n;
    core = "";
    for (const [v, s] of ROMAN) while (left >= v) { core += s; left -= v; }
  } else if (style === "alpha" && n >= 1 && n <= 702) {
    core = n <= 26 ? String.fromCharCode(96 + n) : String.fromCharCode(96 + Math.floor((n - 1) / 26)) + String.fromCharCode(97 + ((n - 1) % 26));
  }
  if (upper && style !== "arabic") core = core.toUpperCase();
  if (/ParenBoth$/.test(type)) return `(${core})`;
  if (/ParenR$/.test(type)) return `${core})`;
  if (/Plain$/.test(type)) return core;
  return `${core}.`;
}

// ── Paragraphs ─────────────────────────────────────────────────────────────

const sameLook = (a: Run, b: Run) => !a.n && !b.n && !a.eq && !b.eq && a.b === b.b && a.i === b.i && a.u === b.u && a.s === b.s && a.sz === b.sz && a.c === b.c && a.f === b.f && a.href === b.href && a.v === b.v;

type Numbers = { count: number[]; type: string[] };

/** Reads the text of the element the scanner has just opened (`p:txBody` or a cell's `a:txBody`). */
export function readText(sc: Scanner, env: TextEnv, head = false, title?: { plain: string }): TextBody | undefined {
  // Whether this body's text was cut is told apart from the deck's, which stays cut however this ends.
  const was = env.spend.cut;
  env.spend.cut = false;
  const body: BodyProps = { ...env.body };
  const chain = [...env.chain];
  const paras: Para[] = [];
  const nums: Numbers = { count: [], type: [] };
  eachChild(sc, (name) => {
    if (name === "a:bodyPr") {
      readBodyPr(sc, body);
      return Walk.Done;
    }
    if (name === "a:lstStyle") {
      const own = newStyle();
      readListStyle(sc, own);
      chain.push(own);
      return Walk.Done;
    }
    if (name === "a:p") {
      if (paras.length >= DECK_MAX_SHAPE_PARAS) {
        env.spend.cut = true;
        return;
      }
      paras.push(readPara(sc, env, chain, body, nums));
      return Walk.Done;
    }
    env.spend.unknown(name);
  });
  const cutHere = env.spend.cut;
  env.spend.cut ||= was;
  while (paras.length && !paras[paras.length - 1].runs.length) paras.pop();
  if (!paras.length) return undefined;
  // The page ends a cut body with an ellipsis: a mark on the paragraph, so that no text, character or weight is added to what the caps hold.
  if (cutHere) paras[paras.length - 1].cut = true;
  if (title) title.plain = paras.map((p) => p.runs.map((r) => (r.n ? String(env.number ?? "") : r.t)).join("")).join(" ").slice(0, 300);
  const ins = [0, 1, 2, 3].map((i) => body.ins?.[i] ?? INSET[i]) as [number, number, number, number];
  return { paras, anchor: body.anchor ?? "t", ins, ...(body.wrap === false ? { nowrap: true as const } : {}), ...(body.vert ? { vert: body.vert } : {}), ...(head ? { head: true as const } : {}) };
}

function readPara(sc: Scanner, env: TextEnv, chain: Style[], body: BodyProps, nums: Numbers): Para {
  const { spend, pal, theme } = env;
  spend.para();
  const own: Lvl = {};
  let level = 0;
  let eff: Lvl | undefined;
  const scale = body.scale ?? 1;
  const effOf = (): Lvl => (eff ??= mergeLvl(effective(chain, level), own));
  const runs: Run[] = [];
  /** The ticks of layout the text of the runs so far costs, which the units of the shape's text are spent by. */
  let ticks = 0;
  /** The characters of the word the text so far ends in: the next text may join it (layout.ts `ticksOf`). */
  let word = 0;
  const end: Lvl = {};
  // A color the deck does not name is the slide's text color, tx1 through its own color map: black only when the theme has none.
  const colorOf = (c: ColorSpec | undefined) => cssColor(c, pal, undefined) ?? cssColor({ base: "tx1", ops: [] }, pal, undefined) ?? "#000000";
  let sz = 0;
  let color = "";
  let face: Para["f"] = "sans";
  const defaults = () => {
    const e = effOf();
    if (!sz) {
      sz = Math.max(1, (e.sz ?? 18) * scale);
      color = colorOf(e.c);
      face = faceOf(e.font, theme);
    }
  };

  const push = (text: string, props: Lvl, extra?: Partial<Run>) => {
    if (runs.length >= DECK_MAX_PARA_RUNS) {
      spend.cut = true;
      return;
    }
    // The text of a shape is kept to its cap: what does not fit is cut, and the deck says so.
    const room = env.units.roomFor(runs.length + 1, ticks);
    if (room < 0) {
      spend.cut = true;
      return;
    }
    const cost = ticksOf(text, word);
    if (cost > room) {
      spend.cut = true;
      text = text.slice(0, fitTicks(text, text.length, room, word));
      if (!text && !extra) return;
    }
    // What was cut leaves nothing for more, so the whole cost is spent.
    ticks += cost;
    word = wordAfter(text, word);
    spend.run();
    defaults();
    const e = effOf();
    const run: Run = { t: text };
    const b = props.b ?? e.b;
    const i = props.i ?? e.i;
    const u = props.u ?? e.u;
    const s = props.s ?? e.s;
    if (b) run.b = true;
    if (i) run.i = true;
    if (u) run.u = true;
    if (s) run.s = true;
    const rsz = props.sz !== undefined ? Math.max(1, props.sz * scale) : undefined;
    if (rsz !== undefined && rsz !== sz) run.sz = rsz;
    const rc = props.c ? colorOf(props.c) : undefined;
    if (rc !== undefined && rc !== color) run.c = rc;
    const rf = props.font ? faceOf(props.font, theme) : undefined;
    if (rf !== undefined && rf !== face) run.f = rf;
    const base = props.base ?? e.base;
    if (base) run.v = base > 0 ? 1 : -1;
    if (props.rid !== undefined) {
      const rel = env.rels.get(props.rid);
      const href = rel?.external && rel.target.length <= PREVIEW_MAX_HREF ? safeLink(rel.target) : undefined;
      if (href) run.href = href;
    }
    Object.assign(run, extra);
    const last = runs[runs.length - 1];
    if (last && !extra && sameLook(last, run) && last.t !== "\n" && text !== "\n") last.t += text;
    else runs.push(run);
  };

  /** The text of the `a:t` the scanner has just opened, cut before it is unescaped. */
  const textOf = (): string => {
    const room = Math.min(spend.room(), DECK_MAX_RUN_CHARS);
    const raw = sc.text();
    const t = unescapeUpTo(raw, room);
    if (t.length >= room && raw.length > room) spend.cut = true;
    spend.spendChars(t.length);
    // A line feed or a carriage return inside the text is white space: `a:br` is the line break.
    return t.replace(/[\r\n]/g, " ");
  };

  eachChild(sc, (name) => {
    if (name === "a:pPr") {
      const lvl = intAttr(sc.attr("lvl"), 0, DECK_MAX_LEVEL, 0)!;
      level = lvl;
      readPPr(sc, own);
      eff = undefined;
      return Walk.Done;
    }
    if (name === "a:r" || name === "a:fld") {
      const props: Lvl = {};
      let text = "";
      // PowerPoint works the number out, and what the file saved beside the field can be old: the page shows the number of the slide the field is drawn on.
      const slideNumber = name === "a:fld" && /^slidenum/.test(sc.attr("type") ?? "");
      eachChild(sc, (n) => {
        if (n === "a:rPr") {
          readRPr(sc, props);
          return Walk.Done;
        }
        if (n === "a:t") {
          text = textOf();
          return Walk.Done;
        }
        spend.unknown(n);
      });
      if (slideNumber) push("", props, { n: true });
      else if (text) push(text, props);
      return Walk.Done;
    }
    if (name === "a:br") {
      const props: Lvl = {};
      eachChild(sc, (n) => {
        if (n !== "a:rPr") return;
        readRPr(sc, props);
        return Walk.Done;
      });
      spend.spendChars(1);
      push("\n", props);
      return Walk.Done;
    }
    if (name === "a:endParaRPr") {
      readRPr(sc, end);
      return Walk.Done;
    }
    // An equation (`mc:AlternateContent` holding `a14:m`) is not drawn: a mark stands in its place.
    if (name === "mc:AlternateContent") push("", {}, { eq: true });
    else spend.unknown(name);
  });

  defaults();
  const e = effOf();
  if (!runs.length && end.sz) sz = Math.max(1, end.sz * scale);
  const para: Para = { runs, sz, c: color, f: face };
  if (e.algn && e.algn !== "l") para.algn = e.algn;
  const visible = runs.some((r) => r.t.trim() !== "" || r.n || r.eq);

  // Bullets and numbers: a paragraph with no text has none, and one that is not numbered ends the numbering at its level and below.
  let bu: Bullet | undefined;
  if (visible && e.bu) {
    const bsz = e.buSz ? Math.max(1, sz * e.buSz) : undefined;
    const bc = e.buClr ? colorOf(e.buClr) : undefined;
    if (e.bu.k === "char") bu = { t: bulletChar(e.bu.ch, e.buFont) };
    else {
      const prev = nums.count[level];
      const n = prev !== undefined && nums.type[level] === e.bu.type ? prev + 1 : e.bu.start;
      nums.count[level] = n;
      nums.type[level] = e.bu.type;
      bu = { t: numberLabel(e.bu.type, n) };
    }
    if (bsz && bsz !== sz) bu.sz = bsz;
    // A bullet with no color of its own follows the first run's, as it does in PowerPoint.
    if (bc) {
      if (bc !== color) bu.c = bc;
    } else if (runs[0]?.c) bu.c = runs[0].c;
  }
  // An empty line numbered the way the list is carries it on: it shows no number and does not count. Any other line that is not numbered ends it.
  if (!(!visible && e.bu?.k === "num" && nums.type[level] === e.bu.type)) {
    const keep = bu && e.bu && e.bu.k === "num" ? level + 1 : level;
    nums.count.length = Math.min(nums.count.length, keep);
    nums.type.length = Math.min(nums.type.length, keep);
  }
  if (bu) para.bu = bu;
  let marL = e.marL;
  let ind = e.ind;
  if (bu && (ind === undefined || ind >= 0)) {
    ind = -342_900;
    marL = marL ?? 342_900 * (level + 1);
  }
  if (marL) para.marL = marL;
  if (ind) para.ind = ind;
  const pts = (s: Lvl["before"]) => (s ? ("pt" in s ? s.pt : s.pct * sz * 1.2) : undefined);
  const before = pts(e.before);
  const after = pts(e.after);
  if (before) para.before = Math.round(before * scale * 100) / 100;
  if (after) para.after = Math.round(after * scale * 100) / 100;
  const line = e.line ? ("pct" in e.line ? e.line.pct : e.line.pt / sz) : undefined;
  const reduced = body.lnRed ? Math.max(0.5, (line ?? 1) - body.lnRed) : line;
  if (reduced !== undefined && reduced !== 1) para.line = Math.round(reduced * 1000) / 1000;
  env.units.take(para);
  return para;
}
