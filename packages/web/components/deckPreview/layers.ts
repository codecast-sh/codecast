// The masters and layouts of a deck, each read once however many slides use them: the theme and color map, the
// text styles for titles, bodies and everything else, the placeholders (kept for the slides to inherit from),
// the decorative shapes drawn under every slide that shows them, and the background.
import { decodedTarget, partPath, relOfType, type Rel } from "../filePreview/parts";
import { eachChild, Walk } from "../filePreview/walk";
import { Cut, Damaged, type Scanner } from "../filePreview/xml";
import { DEFAULT_MAP, type Palette } from "./color";
import type { ImageUses } from "./imageUses";
import { DECK_MAX_LAYER_SHAPES, DECK_MAX_LAYER_UNITS } from "./limits";
import type { Fill, Shape } from "./model";
import type { PhMap } from "./placeholders";
import { ShapeReader, type Again, type ReadEnv } from "./shapes";
import { nothingSaid, type Said, type Spend } from "./spend";
import { newStyle, readListStyle, type Style } from "./textStyle";
import type { Theme } from "./theme";
import { Units } from "./weight";

/** The color map a part writes: `p:clrMap` in a master, `a:overrideClrMapping` in a layout or slide. Found by looking for the tag, because it follows the shapes that use it. */
export function readClrMap(xml: string, base: Record<string, string>): Record<string, string> {
  const at = xml.search(/<[A-Za-z0-9]{1,8}:(clrMap|overrideClrMapping)\s/);
  if (at < 0) return base;
  const end = xml.indexOf(">", at);
  const tag = xml.slice(at, end < 0 ? at + 1_000 : Math.min(end, at + 1_000));
  const map = { ...base };
  for (const m of tag.matchAll(/\s(bg1|tx1|bg2|tx2|accent[1-6]|hlink|folHlink)="([A-Za-z0-9]{1,8})"/g)) map[m[1]] = m[2];
  return map;
}

/** What a master or a layout says of its shapes and of its background, each the deck's to say once a slide shows it. */
export type LayerSaid = { shapes: Said; bg: Said };
export type Master = { theme: Theme; map: Record<string, string>; styles: { title: Style; body: Style; other: Style }; phs: PhMap; layer: number; said: LayerSaid; bg?: Fill; bgAgain?: Again };
export type Layout = { phs: PhMap; layer: number; said: LayerSaid; bg?: Fill; bgAgain?: Again; showMaster: boolean; map: Record<string, string> };

/** What reading a layout or master needs from the deck around it. */
export type LayerCtx = { spend: Spend; uses: ImageUses; defStyle: Style; layers: Shape[][]; title: { plain: string } };

const palette = (theme: Theme, map: Record<string, string>): Palette => ({ scheme: theme.scheme, map });

function envFor(c: LayerCtx, theme: Theme, map: Record<string, string>, rels: Map<string, Rel>, part: string, styles: Master["styles"]): ReadEnv {
  return { spend: c.spend, theme, pal: palette(theme, map), rels, dir: part.slice(0, part.lastIndexOf("/")), uses: c.uses, defStyle: c.defStyle, masterStyles: styles, collect: new Map(), units: new Units(DECK_MAX_LAYER_UNITS), title: c.title };
}

/** What a `p:cSld` holds, filled as it is read so that a read cut short keeps every shape it finished. */
export type CSld = { shapes: Shape[]; bg?: Fill; bgAgain?: Again };

/** Reads the shapes, placeholders and background of the `p:cSld` the scanner has just opened into `into`. */
export function readCSld(sc: Scanner, env: ReadEnv, into: CSld, bgSaid = env.spend.said): void {
  const reader = new ShapeReader(env);
  eachChild(sc, (name) => {
    if (name === "p:bg") {
      const { said } = env.spend;
      env.spend.said = bgSaid;
      const { fill, again } = reader.background(sc);
      env.spend.said = said;
      into.bg = fill;
      into.bgAgain = again;
      return Walk.Done;
    }
    if (name === "p:spTree") {
      reader.readTree(sc, into.shapes, []);
      return Walk.Done;
    }
    env.spend.unknown(name);
  });
}

/** Reads a part whose decorative shapes are a layer the slides share: what it holds, what it said, and the index of the layer, or -1 when there is nothing to draw. */
function readLayer(c: LayerCtx, read: (cs: CSld, bgSaid: Said) => void): CSld & { layer: number; said: LayerSaid } {
  const cs: CSld = { shapes: [] };
  const deck = c.spend.said;
  const said = { shapes: nothingSaid(), bg: nothingSaid() };
  c.spend.said = said.shapes;
  c.spend.begin(DECK_MAX_LAYER_SHAPES);
  guarded(c.spend, () => read(cs, said.bg));
  const layer = cs.shapes.length ? c.layers.push(cs.shapes) - 1 : -1;
  c.spend.said = deck;
  return { ...cs, layer, said };
}

/** An element beside the `p:cSld` of a slide, a layout or a master that nothing reads. A transition comes wrapped in a choice of its own: how the slide plays, not what it holds. */
export function unknownBeside(spend: Spend, name: string): void {
  if (name !== "mc:AlternateContent") spend.unknown(name);
}

/** Runs a read of one part, which may run out of a budget: what was read stays, and the deck says it was cut. */
export function guarded(spend: Spend, read: () => void): void {
  try {
    read();
  } catch (e) {
    if (!(e instanceof Cut || e instanceof Damaged)) throw e;
    spend.cut = true;
  }
}

export function readMaster(sc: Scanner, xml: string, c: LayerCtx, theme: Theme, rels: Map<string, Rel>, part: string): Master {
  const map = readClrMap(xml, DEFAULT_MAP);
  const styles = { title: newStyle(), body: newStyle(), other: newStyle() };
  const env = envFor(c, theme, map, rels, part, styles);
  const { layer, said, bg, bgAgain } = readLayer(c, (cs, bgSaid) =>
    eachChild(sc, (name) => {
      if (name === "p:cSld") {
        readCSld(sc, env, cs, bgSaid);
        return Walk.Done;
      }
      if (name === "p:txStyles") {
        eachChild(sc, (n) => {
          const into = n === "p:titleStyle" ? styles.title : n === "p:bodyStyle" ? styles.body : n === "p:otherStyle" ? styles.other : undefined;
          if (!into) return;
          readListStyle(sc, into);
          return Walk.Done;
        });
        return Walk.Done;
      }
      unknownBeside(c.spend, name);
    }),
  );
  return { theme, map, styles, phs: env.collect!, layer, said, bg, bgAgain };
}

export function readLayout(sc: Scanner, xml: string, c: LayerCtx, master: Master, rels: Map<string, Rel>, part: string): Layout {
  const map = readClrMap(xml, master.map);
  const env = envFor(c, master.theme, map, rels, part, master.styles);
  env.master = master.phs;
  const show = sc.attr("showMasterSp");
  const { layer, said, bg, bgAgain } = readLayer(c, (cs, bgSaid) =>
    eachChild(sc, (name) => {
      if (name === "p:cSld") {
        readCSld(sc, env, cs, bgSaid);
        return Walk.Done;
      }
      unknownBeside(c.spend, name);
    }),
  );
  return { phs: env.collect!, layer, said, bg, bgAgain, showMaster: show !== "0" && show !== "false", map };
}

/**
 * The shapes of a master or a layout read again as they look under another color map, which is what a slide that overrides
 * the map shows of them. Returns the index of the new layer, or -1 when the part has no shapes to draw. The part was read once already,
 * and what it said then stands for this read too.
 */
export function readLayerAgain(sc: Scanner, c: LayerCtx, theme: Theme, map: Record<string, string>, rels: Map<string, Rel>, part: string, styles: Master["styles"], master?: PhMap): number {
  const env = envFor(c, theme, map, rels, part, styles);
  env.master = master;
  return readLayer(c, (cs) =>
    eachChild(sc, (name) => {
      if (name === "p:cSld") {
        readCSld(sc, env, cs);
        return Walk.Done;
      }
    }),
  ).layer;
}

/** The relationship of a type of a part, as a path in the zip. */
export function targetOf(rels: Map<string, Rel>, type: string, dir: string): string | undefined {
  const t = relOfType(rels, type);
  return t ? partPath(dir, decodedTarget(t)) : undefined;
}
