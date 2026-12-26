// The shape tree of a slide, layout or master: text boxes and placeholders, pictures, groups (flattened into
// the slide's coordinates), connectors, tables and the things that become a placeholder mark (a chart, a
// diagram, a video). A shape is pushed only once it is whole, so a read that runs out of budget keeps every
// shape it finished. A placeholder takes its position, box and text style from its layout and master. In a
// layout or master a placeholder is never drawn (its prompt text, "Click to edit", is not the deck's): it only
// teaches the slides that use it.
import { PREVIEW_MAX_ALT } from "../filePreview/limits";
import type { Rel } from "../filePreview/parts";
import { unescapeUpTo } from "../filePreview/unescape";
import { eachChild, intAttr, Walk } from "../filePreview/walk";
import type { Scanner } from "../filePreview/xml";
import { readColor, rgbOf, type ColorSpec, type Palette, type Rgb } from "./color";
import { isFillName, mergeLine, readFill, readLine, resolveFill, resolveLine, type SFill, type SLine } from "./fill";
import { geomOf, place, readPrst, readXfrm, type Geom, type Tf } from "./geometry";
import type { ImageUses } from "./imageUses";
import { DECK_MAX_GROUP_DEPTH, DECK_MAX_SHAPE_UNITS } from "./limits";
import type { Box, Fill, Placeholder, Shape, TextBody } from "./model";
import { findIn, findInMaster, record, typeOf, type PhInfo, type PhMap, type PhRef } from "./placeholders";
import { nothingSaid, type Spend } from "./spend";
import { readTable } from "./table";
import { readBodyPr, readText, type BodyProps, type TextEnv } from "./text";
import { newStyle, readListStyle, type Style } from "./textStyle";
import type { Theme } from "./theme";
import { Units } from "./weight";

/** A background made again for another palette: a slide that overrides the color map shows the background it inherits through its own. */
export type Again = (pal: Palette) => Fill | undefined;

/** What reading one part (a slide, a layout, a master) needs to know. */
export type ReadEnv = {
  spend: Spend;
  theme: Theme;
  pal: Palette;
  rels: Map<string, Rel>;
  dir: string;
  uses: ImageUses;
  /** The presentation's default text style, and the master's styles for titles, bodies and everything else. */
  defStyle: Style;
  masterStyles: { title: Style; body: Style; other: Style };
  /** A slide: the layout's and the master's placeholders. A layout or master: where its own are kept. */
  layout?: PhMap;
  master?: PhMap;
  collect?: PhMap;
  /** A layout or master: the text of all its shapes shares this cap. A slide's shapes each have a cap of their own. */
  units?: Units;
  /** The title of the slide. */
  title: { plain: string };
  /** The number PowerPoint gives the slide being read. */
  number?: number;
};

/** The children of a shape tree. */
const TREE = new Set(["p:sp", "p:cxnSp", "p:pic", "p:graphicFrame", "p:grpSp", "mc:AlternateContent", "p:contentPart"]);
const cannotDraw = (requires: string | undefined) => requires !== undefined && requires.split(" ").some((r) => r === "am3d" || r === "a14");
/** Whether a text body holds words (or a number, or an equation) a person would read. */
const hasWords = (text: TextBody | undefined): boolean => !!text?.paras.some((p) => p.runs.some((r) => r.t.trim() !== "" || r.n || r.eq));
const alt = (sc: Scanner) => unescapeUpTo(sc.attr("descr") ?? "", PREVIEW_MAX_ALT);

export type Nv = { ph?: PhRef; alt: string; hidden: boolean; txBox: boolean; media?: "video" | "audio" };

/** Reads the non-visual properties of a shape: its description, the placeholder it is, whether it is hidden. */
export function readNv(sc: Scanner): Nv {
  const nv: Nv = { alt: "", hidden: false, txBox: false };
  const into = (name: string): void | typeof Walk.Done => {
    if (name === "p:cNvPr") {
      nv.alt = alt(sc);
      nv.hidden = sc.attr("hidden") === "1" || sc.attr("hidden") === "true";
    } else if (name === "p:cNvSpPr") nv.txBox = sc.attr("txBox") === "1" || sc.attr("txBox") === "true";
    else if (name === "p:nvPr") {
      eachChild(sc, (n) => {
        if (n === "p:ph") {
          const idx = intAttr(sc.attr("idx"), 0, 100_000);
          nv.ph = { type: typeOf(sc.attr("type")), ...(idx !== undefined ? { idx } : {}) };
        } else if (n === "a:videoFile" || n === "p14:media") nv.media = "video";
        else if (n === "a:audioFile") nv.media = "audio";
      });
      return Walk.Done;
    }
  };
  eachChild(sc, into);
  return nv;
}

/** What a shape's style (`p:style`) names: a number into the theme's fill and outline lists, with the color those styles use. */
type StyleRef = { fill?: { idx: number; c?: ColorSpec }; ln?: { idx: number; c?: ColorSpec }; font?: ColorSpec };

function readStyleRef(sc: Scanner): StyleRef {
  const out: StyleRef = {};
  eachChild(sc, (name) => {
    if (name !== "a:fillRef" && name !== "a:lnRef" && name !== "a:fontRef") return;
    const idx = intAttr(sc.attr("idx"), 0, 2000, 0)!;
    let c: ColorSpec | undefined;
    eachChild(sc, () => {
      c = readColor(sc) ?? c;
      return Walk.Done;
    });
    if (name === "a:fillRef") out.fill = { idx, c };
    else if (name === "a:lnRef") out.ln = { idx, c };
    else out.font = c;
    return Walk.Done;
  });
  return out;
}

export class ShapeReader {
  constructor(private readonly env: ReadEnv) {}

  /** The fill of the group being read, for the shapes in it that ask for it (`a:grpFill`). */
  private ofGroup: SFill | null | undefined;

  private get spend() {
    return this.env.spend;
  }

  /** Reads the children of the element the scanner has just opened (a `p:spTree`, a group, an alternate branch) into `out`. */
  readTree(sc: Scanner, out: Shape[], tfs: Tf[]): void {
    eachChild(sc, (name) => {
      if (!TREE.has(name)) {
        this.spend.unknown(name);
        return;
      }
      this.readOne(sc, name, out, tfs);
      return Walk.Done;
    });
  }

  private push(out: Shape[], shape: Shape | undefined, tfs: Tf[]): void {
    if (!shape) return;
    if (tfs.length) {
      const placed = placeBox(shape, tfs);
      for (const k of ["x", "y", "w", "h", "rot", "fh", "fv"] as const) {
        if (placed[k] === undefined) delete (shape as Record<string, unknown>)[k];
        else (shape as Record<string, unknown>)[k] = placed[k];
      }
    }
    out.push(shape);
  }

  /** Of an `mc:AlternateContent` exactly one branch is read: the first `mc:Choice` that asks for nothing the reader cannot draw, else the `mc:Fallback`. */
  private alternate(sc: Scanner, out: Shape[], tfs: Tf[]): void {
    if (!this.spend.enter()) return;
    let chosen = false;
    /** Where the chosen branch put a lone mark for ink: PowerPoint writes the picture of the ink in the fallback, which is the one to show. */
    let ink = -1;
    eachChild(sc, (name) => {
      if (chosen) {
        if (ink < 0 || name !== "mc:Fallback") return;
        const picture: Shape[] = [];
        this.readTree(sc, picture, tfs);
        if (picture.some((s) => s.k === "pic")) out.splice(ink, out.length - ink, ...picture);
        ink = -1;
        return Walk.Done;
      }
      if (!(name === "mc:Choice" ? !cannotDraw(sc.attr("Requires")) : name === "mc:Fallback")) return;
      chosen = true;
      const before = out.length;
      this.readTree(sc, out, tfs);
      const first = out[before];
      if (out.length === before + 1 && first?.k === "ph" && first.what === "ink") ink = before;
      return Walk.Done;
    });
    // Nothing to take: every choice asks for what cannot be drawn, and there is no fallback to show instead.
    if (!chosen) this.spend.omit();
    this.spend.leave();
  }

  private group(sc: Scanner, out: Shape[], tfs: Tf[]): void {
    if (tfs.length >= DECK_MAX_GROUP_DEPTH || !this.spend.enter()) {
      // A group nested past what is followed is stepped over, and the deck says it was cut.
      this.spend.cut = true;
      sc.skip();
      return;
    }
    let tf: Tf | undefined;
    let hidden = false;
    const outer = this.ofGroup;
    this.ofGroup = undefined;
    eachChild(sc, (name) => {
      if (name === "p:nvGrpSpPr") {
        const nv = readNv(sc);
        hidden = nv.hidden;
        this.hush(nv);
        return Walk.Done;
      }
      if (name === "p:grpSpPr") {
        eachChild(sc, (n) => {
          if (isFillName(n)) {
            // A group may ask for the fill of the group it is in.
            this.ofGroup = n === "a:grpFill" ? outer : readFill(sc);
            return Walk.Done;
          }
          if (n !== "a:xfrm") return;
          const x = readXfrm(sc);
          if (x) tf = { box: x.box, ch: x.ch ?? { x: x.box.x, y: x.box.y, w: x.box.w, h: x.box.h } };
          return Walk.Done;
        });
        return Walk.Done;
      }
      if (!TREE.has(name)) {
        this.spend.unknown(name);
        return;
      }
      // A group that is hidden is not drawn, and nothing in it is: it shows nothing and still holds what it holds, so the deck says so.
      if (hidden) {
        if (!this.env.collect) this.spend.omit("shapes");
        return;
      }
      // The transform of the group is known by the time its children come: `p:grpSpPr` precedes them.
      this.readOne(sc, name, out, tf ? [...tfs, tf] : tfs);
      return Walk.Done;
    });
    this.ofGroup = outer;
    this.spend.leave();
  }

  /** Of a layout or master its placeholders and what it hides are on no slide: nothing one of them holds is said (until its end, see `readOne`). */
  private hush(nv: Nv): void {
    if (this.env.collect && (nv.ph || nv.hidden)) this.spend.said = nothingSaid();
  }

  /** One child of a tree: the element the scanner has just opened. */
  private readOne(sc: Scanner, name: string, out: Shape[], tfs: Tf[]): void {
    const { said } = this.spend;
    this.readKind(sc, name, out, tfs);
    this.spend.said = said;
  }

  private readKind(sc: Scanner, name: string, out: Shape[], tfs: Tf[]): void {
    switch (name) {
      case "p:sp":
      case "p:cxnSp":
        this.spend.shape();
        return this.push(out, this.sp(sc, name === "p:cxnSp"), tfs);
      case "p:pic":
        this.spend.shape();
        return this.push(out, this.pic(sc), tfs);
      case "p:graphicFrame":
        this.spend.shape();
        return this.push(out, this.frame(sc), tfs);
      case "p:grpSp":
        this.spend.shape();
        return this.group(sc, out, tfs);
      case "mc:AlternateContent":
        return this.alternate(sc, out, tfs);
      case "p:contentPart":
        this.spend.shape();
        return this.push(out, this.ink(sc), tfs);
      default:
        this.spend.shape();
        sc.skip();
    }
  }

  // ── A shape with text, a connector ────────────────────────────────────────

  private sp(sc: Scanner, connector: boolean): Shape | undefined {
    const { env } = this;
    const { pal, theme, spend } = env;
    let nv: Nv = { alt: "", hidden: false, txBox: false };
    let xfrm: Box | undefined;
    let geom: Geom | undefined;
    let fill: SFill | null | undefined;
    /** The fill is that of the group the shape is in. */
    let shared = false;
    let ln: SLine | undefined;
    let style: StyleRef = {};
    let info: { layout?: PhInfo; master?: PhInfo } = {};
    let text: TextBody | undefined;
    let ownBody: BodyProps = {};
    let ownLst: Style = newStyle();
    let isTitle = false;

    eachChild(sc, (name) => {
      if (name === "p:nvSpPr" || name === "p:nvCxnSpPr") {
        nv = readNv(sc);
        this.hush(nv);
        if (nv.ph && !env.collect) info = { layout: findIn(env.layout, nv.ph), master: findInMaster(env.master, nv.ph) };
        return Walk.Done;
      }
      if (name === "p:spPr") {
        const pr = readSpPr(sc);
        xfrm = pr.box;
        geom = pr.geom;
        shared = !!pr.ofGroup;
        // A shape that takes the fill of a group with none has none, whatever its style or its placeholder says.
        fill = shared ? (this.ofGroup ?? null) : pr.fill;
        ln = pr.ln;
        return Walk.Done;
      }
      if (name === "p:style") {
        style = readStyleRef(sc);
        return Walk.Done;
      }
      if (name === "p:txBody") {
        if (env.collect && nv.ph) {
          // A layout's or master's placeholder gives its slides a box and a list style, never its prompt.
          eachChild(sc, (n) => {
            if (n === "a:bodyPr") readBodyPr(sc, ownBody);
            else if (n === "a:lstStyle") readListStyle(sc, ownLst);
            else return;
            return Walk.Done;
          });
          return Walk.Done;
        }
        // The color the shape's style gives its text comes right after the presentation's default, and everything stronger comes after it.
        const chain: Style[] = [env.defStyle];
        if (style.font) chain.push(Array.from({ length: 9 }, () => ({ c: style.font })));
        let body: BodyProps = {};
        if (nv.ph) {
          const kind = nv.ph.type === "title" || nv.ph.type === "ctrTitle" ? "title" : nv.ph.type === "dt" || nv.ph.type === "ftr" || nv.ph.type === "sldNum" ? "other" : "body";
          chain.push(env.masterStyles[kind]);
          for (const i of [info.master, info.layout]) {
            if (!i) continue;
            chain.push(i.lst);
            body = { ...body, ...i.body, ins: mergeIns(body.ins, i.body.ins) };
          }
          isTitle = nv.ph.type === "title" || nv.ph.type === "ctrTitle";
        }
        const tenv: TextEnv = { spend, pal, theme, rels: env.rels, chain, body, number: env.number, units: env.units ?? new Units(DECK_MAX_SHAPE_UNITS) };
        const title = { plain: "" };
        text = readText(sc, tenv, isTitle, title);
        if (isTitle && title.plain && !env.title.plain) env.title.plain = title.plain.trim();
        return Walk.Done;
      }
      this.spend.unknown(name);
    });

    if (nv.ph && env.collect) {
      // The slide that takes this fill has relationships of its own: a picture is still named by those of the part that lends it.
      if (fill?.k === "pic") fill = { ...fill, from: { rels: env.rels, dir: env.dir } };
      record(env.collect, nv.ph, { box: xfrm, body: ownBody, lst: ownLst, fill, ln });
      return undefined;
    }
    if (nv.hidden) {
      // A shape the author hid shows nothing; one that holds words still holds them, and the deck says so.
      if (!env.collect && hasWords(text)) this.spend.omit("shapes");
      return undefined;
    }
    const box = xfrm ?? info.layout?.box ?? info.master?.box;
    if (!box) {
      // Nowhere to be drawn, as PowerPoint would not either: said, when there was text in it.
      if (hasWords(text)) this.spend.omit("shapes");
      return undefined;
    }
    const g = geom ?? geomOf(connector ? "line" : undefined, undefined);
    // What the shape does not say itself comes from its layout, its master, then its style.
    let sfill: SFill | null | undefined = fill;
    if (sfill === undefined) sfill = info.layout?.fill !== undefined ? info.layout.fill : info.master?.fill;
    let sln: SLine | undefined = mergeLine(mergeLine(info.master?.ln, info.layout?.ln), ln);
    const phOf = (c: ColorSpec | undefined): Rgb | undefined => (c ? rgbOf(c, pal)?.rgb : undefined);
    let fillPh: Rgb | undefined;
    let linePh: Rgb | undefined;
    if (sfill === undefined && style.fill && style.fill.idx > 0) {
      sfill = (style.fill.idx >= 1001 ? theme.bgFills[style.fill.idx - 1001] : theme.fills[style.fill.idx - 1]) ?? undefined;
      fillPh = phOf(style.fill.c);
    }
    if (style.ln && style.ln.idx > 0) {
      sln = mergeLine(theme.lines[style.ln.idx - 1], sln);
      linePh = phOf(style.ln.c);
    }
    const resolved: Fill | undefined = g.geom === "line" ? undefined : shared ? this.groupFill(sfill) : this.fill(sfill, fillPh);
    const line = resolveLine(sln, pal, linePh);
    if (!resolved && !line && !text) return undefined;
    // An arrow or a star drawn as its box looks like one only where the box is seen: words in a shape with no fill and no outline are where they belong.
    if (g.simpler && (resolved || line)) this.spend.said.simpler = true;
    const shape: Shape = { k: "sp", ...box, geom: g.geom };
    if (g.radius !== undefined) shape.radius = g.radius;
    if (resolved) shape.fill = resolved;
    if (line) shape.ln = line;
    if (text) shape.text = text;
    return shape;
  }

  /** A shape's part of the fill of its group. The page fills each shape by itself: a color is the same, a gradient runs over the shape where it ran over the group, and a picture would show whole in every shape, so it is left out. Both are said. */
  private groupFill(f: SFill | null | undefined): Fill | undefined {
    if (f?.k === "pic") {
      this.spend.omit("images");
      return undefined;
    }
    const drawn = this.fill(f, undefined);
    if (drawn?.k === "grad") this.spend.said.simpler = true;
    return drawn;
  }

  /** A fill as the page draws it, with a picture fill registered with the uses of that picture. */
  private fill(f: SFill | null | undefined, ph: Rgb | undefined): Fill | undefined {
    const { env } = this;
    const from = f?.k === "pic" ? f.from : undefined;
    // A theme paints its texture in two shades of the color the style is used with. The page has no such effect, and the texture in its own gray would hide the words on it: the color alone is drawn, and said.
    if (from?.theme && f?.k === "pic" && f.tone) {
      env.spend.omit("images");
      return resolveFill({ k: "solid", c: f.tone }, env.pal, ph, () => undefined);
    }
    return resolveFill(f, env.pal, ph, (rid) => {
      const found = env.uses.find(env.spend, from?.rels ?? env.rels, from?.dir ?? env.dir, rid);
      if (!found.part) {
        // A picture the shape was filled with that is not there to be read (outside the file, or past a cap): left out, and said.
        env.spend.omit("images");
        return undefined;
      }
      const fill = { k: "pic" as const, at: -1 };
      const { said } = env.spend;
      env.uses.add(found.part, {
        said,
        at: (i) => {
          fill.at = i;
        },
        unshown: () => {
          Object.assign(fill, { k: "solid", c: "rgba(0,0,0,0)" }, { at: undefined });
          said.left.add("images");
        },
      });
      return fill;
    });
  }

  /** The fill of a slide's, layout's or master's background (`p:bg`): a fill of its own, or a style by number. */
  background(sc: Scanner): { fill?: Fill; again?: Again } {
    const { env } = this;
    let result: Fill | undefined;
    let again: Again | undefined;
    eachChild(sc, (name) => {
      if (name === "p:bgPr") {
        eachChild(sc, (n) => {
          if (!isFillName(n)) return;
          const f = readFill(sc);
          result = this.fill(f, undefined);
          if (f && f.k !== "pic") again = (pal) => resolveFill(f, pal, undefined, () => undefined);
          return Walk.Done;
        });
        return Walk.Done;
      }
      if (name === "p:bgRef") {
        const idx = intAttr(sc.attr("idx"), 0, 2000, 0)!;
        let c: ColorSpec | undefined;
        eachChild(sc, () => {
          c = readColor(sc) ?? c;
          return Walk.Done;
        });
        const style = idx >= 1001 ? env.theme.bgFills[idx - 1001] : idx > 0 ? env.theme.fills[idx - 1] : undefined;
        result = this.fill(style, c ? rgbOf(c, env.pal)?.rgb : undefined);
        if (style && style.k !== "pic") again = (pal) => resolveFill(style, pal, c ? rgbOf(c, pal)?.rgb : undefined, () => undefined);
        return Walk.Done;
      }
    });
    return { fill: result, again };
  }

  // ── Pictures ──────────────────────────────────────────────────────────────

  private pic(sc: Scanner): Shape | undefined {
    const { env } = this;
    let nv: Nv = { alt: "", hidden: false, txBox: false };
    let xfrm: Box | undefined;
    let rid: string | undefined;
    let crop: [number, number, number, number] | undefined;
    let geom: Geom | undefined;
    let ln: SLine | undefined;
    let info: PhInfo | undefined;
    eachChild(sc, (name) => {
      if (name === "p:nvPicPr") {
        nv = readNv(sc);
        this.hush(nv);
        if (nv.ph && !env.collect) info = findIn(env.layout, nv.ph) ?? findInMaster(env.master, nv.ph);
        return Walk.Done;
      }
      // PowerPoint for Mac writes a pasted PDF as a choice only a Mac draws, with a bitmap of it as the fallback: the fallback is the one to show.
      if (name === "mc:AlternateContent" || name === "mc:Fallback") return Walk.Into;
      if (name === "mc:Choice") return;
      if (name === "p:blipFill") {
        eachChild(sc, (n) => {
          if (n === "a:blip") rid = sc.attr("r:embed") ?? sc.attr("r:link");
          else if (n === "a:srcRect") {
            const side = (a: string) => (intAttr(sc.attr(a), -100_000, 95_000, 0)! / 100_000);
            const c: [number, number, number, number] = [side("l"), side("t"), side("r"), side("b")];
            if (c.some((v) => v) && c[0] + c[2] < 0.98 && c[1] + c[3] < 0.98) crop = c;
          }
        });
        return Walk.Done;
      }
      if (name === "p:spPr") {
        const pr = readSpPr(sc);
        xfrm = pr.box;
        geom = pr.geom;
        ln = pr.ln;
        return Walk.Done;
      }
      this.spend.unknown(name);
    });
    // Of a layout or master its placeholders and what it hides are not on the slides, and nothing is said of them. A logo or a photo it draws is on every slide.
    if (env.collect && (nv.ph || nv.hidden)) return undefined;
    if (nv.hidden) {
      this.spend.omit("images");
      return undefined;
    }
    const box = xfrm ?? info?.box;
    if (!box) {
      // A picture with nowhere to be drawn: said, as it is for words and frames.
      this.spend.omit("images");
      return undefined;
    }
    if (geom?.simpler) this.spend.said.simpler = true;
    if (nv.media) return { k: "ph", ...box, what: nv.media, alt: nv.alt || undefined };
    const found = env.uses.find(env.spend, env.rels, env.dir, rid);
    if (found.linked) return { k: "ph", ...box, what: "linked", alt: nv.alt || undefined };
    if (!found.part) return { k: "ph", ...box, what: "image", alt: nv.alt || undefined };
    const shape: Shape = { k: "pic", ...box, at: -1, alt: nv.alt };
    if (crop) shape.crop = crop;
    if (geom && (geom.geom === "ellipse" || geom.geom === "round")) shape.geom = geom.geom;
    const line = resolveLine(ln, env.pal, undefined);
    if (line) shape.ln = line;
    env.uses.add(found.part, {
      said: env.spend.said,
      at: (i) => void (shape.at = i),
      unshown: (what) => {
        const keep = { x: shape.x, y: shape.y, w: shape.w, h: shape.h, rot: shape.rot, fh: shape.fh, fv: shape.fv };
        for (const key of Object.keys(shape)) delete (shape as Record<string, unknown>)[key];
        Object.assign(shape, { k: "ph", what, ...(nv.alt ? { alt: nv.alt } : {}) }, ...Object.entries(keep).filter(([, v]) => v !== undefined).map(([k, v]) => ({ [k]: v })));
      },
    });
    return shape;
  }

  // ── Ink ───────────────────────────────────────────────────────────────────

  /** A stroke of ink (`p:contentPart`, with its place in `p14:xfrm`) is a mark that names it; one with no place to be drawn is announced. */
  private ink(sc: Scanner): Shape | undefined {
    let box: Box | undefined;
    eachChild(sc, (name) => {
      if (name !== "p14:xfrm" && name !== "p:xfrm") return;
      box = readXfrm(sc)?.box;
      return Walk.Done;
    });
    if (!box) {
      this.spend.omit("shapes");
      return undefined;
    }
    return { k: "ph", ...box, what: "ink" };
  }

  // ── Tables and the frames that hold what the page cannot draw ─────────────

  private frame(sc: Scanner): Shape | undefined {
    const { env } = this;
    let nv: Nv = { alt: "", hidden: false, txBox: false };
    let xfrm: Box | undefined;
    let result: Shape | undefined;
    let kind: Placeholder = "object";
    let isTable = false;
    eachChild(sc, (name) => {
      if (name === "p:nvGraphicFramePr") {
        nv = readNv(sc);
        this.hush(nv);
        return Walk.Done;
      }
      if (name === "p:xfrm") {
        xfrm = readXfrm(sc)?.box;
        return Walk.Done;
      }
      if (name === "a:graphic") return Walk.Into;
      if (name !== "a:graphicData") {
        this.spend.unknown(name);
        return;
      }
      const uri = sc.attr("uri") ?? "";
      if (/\/table$/.test(uri)) {
        isTable = true;
        eachChild(sc, (n) => {
          if (n !== "a:tbl") {
            this.spend.unknown(n);
            return;
          }
          if (!xfrm || nv.hidden) return;
          const tenv: Omit<TextEnv, "units"> = { spend: env.spend, pal: env.pal, theme: env.theme, rels: env.rels, chain: [env.defStyle], body: {} };
          result = readTable(sc, tenv, xfrm);
          return Walk.Done;
        });
        return Walk.Done;
      }
      kind = /chart/.test(uri) ? "chart" : /diagram/.test(uri) ? "diagram" : "object";
      return; // skipped whole: an embedded object is a mark, not something read
    });
    if (env.collect && (nv.ph || nv.hidden)) return undefined;
    if (nv.hidden) {
      this.spend.omit("shapes");
      return undefined;
    }
    if (!xfrm) {
      // A chart, a table or an object with no place on the slide is not drawn, and the deck says so.
      this.spend.omit("shapes");
      return undefined;
    }
    // A table with no rows is not an embedded object: it is nothing to draw.
    return result ?? (isTable ? undefined : { k: "ph", ...xfrm, what: kind, alt: nv.alt || undefined });
  }
}

/** What a shape's `p:spPr` says: where it is, which preset it is, how it is filled (`ofGroup`: as its group is) and outlined. */
type SpPr = { box?: Box; geom?: Geom; fill?: SFill | null; ofGroup?: true; ln?: SLine };
function readSpPr(sc: Scanner): SpPr {
  const out: SpPr = {};
  eachChild(sc, (n) => {
    if (n === "a:xfrm") out.box = readXfrm(sc)?.box;
    else if (n === "a:prstGeom") out.geom = readPrst(sc);
    else if (n === "a:custGeom") {
      out.geom = { geom: "rect", simpler: true };
      return;
    } else if (n === "a:grpFill") out.ofGroup = true;
    else if (isFillName(n)) {
      const f = readFill(sc);
      if (f !== undefined) out.fill = f;
    } else if (n === "a:ln") out.ln = readLine(sc);
    else return;
    return Walk.Done;
  });
  return out;
}

const mergeIns = (a: Array<number | undefined> | undefined, b: Array<number | undefined> | undefined) => [0, 1, 2, 3].map((i) => b?.[i] ?? a?.[i]);

/** A shape's box placed through its groups. */
const placeBox = (shape: Shape, tfs: Tf[]): Box => place({ x: shape.x, y: shape.y, w: shape.w, h: shape.h, rot: shape.rot, fh: shape.fh, fv: shape.fv }, tfs);
