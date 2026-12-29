// A presentation as the preview shows it. Pure bytes in, plain data out, so it runs the same in the worker and
// on the main thread (where a browser has no workers). Only the parts a reader needs are inflated (the
// presentation, each slide, the layouts and masters they use, a theme, the notes) under the zip limits, and a
// picture is inflated only when a shape uses it and its size and header allow it. A layout or master is read
// once however many slides use it, and what a slide draws of them is counted against the deck's draws.
import { failureOf } from "../filePreview/failureOf";
import { loadImage } from "../filePreview/images";
import { decodedTarget, decodePart, partPath, readRels, relOfType, type Rel } from "../filePreview/parts";
import { eachChild, intAttr, openRoot, Walk } from "../filePreview/walk";
import { Cut, Damaged, Scanner } from "../filePreview/xml";
import { SheetFileError, openZip } from "../sheets/xlsxZip";
import { ImageUses } from "./imageUses";
import { guarded, readClrMap, readCSld, readLayout, readLayerAgain, readMaster, targetOf, unknownBeside, type CSld, type Layout, type LayerCtx, type Master } from "./layers";
import {
  DECK_MAX_EVENTS,
  DECK_MAX_FIRST_NUMBER,
  DECK_MAX_LAYER_VARIANTS,
  DECK_MAX_LAYOUTS,
  DECK_MAX_MASTERS,
  DECK_MAX_IMAGES_TOTAL_PIXELS,
  DECK_MAX_SHAPES,
  DECK_MAX_SIDE_EVENTS,
  DECK_MAX_SIDE_PARTS,
  DECK_MAX_SIDE,
  DECK_MAX_SLIDE_EVENTS,
  DECK_MAX_SLIDES,
  DECK_MIN_SIDE,
  DECK_ZIP,
} from "./limits";
import { LEFT_KINDS, type DeckPreviewData, type Shape, type Slide } from "./model";
import { readNotes } from "./notes";
import { ShapeReader, type ReadEnv } from "./shapes";
import { Spend, type Said } from "./spend";
import { newStyle, readListStyle } from "./textStyle";
import { readTheme, emptyTheme, type Theme } from "./theme";
import { drawnWeight, layerWeight } from "./weight";

export { failureOf };

/** A layout with the master it sits on, and where each was read from. */
type Found = { layout: Layout; master: Master; path: string; masterPath: string };
/** The comments parts a slide points to, as paths in the zip (the legacy kind and the modern one are both `.../comments`). */
function commentParts(rels: Map<string, Rel>, dir: string): string[] {
  const found: string[] = [];
  for (const rel of rels.values()) {
    if (rel.external || !rel.type.endsWith("/comments")) continue;
    const path = partPath(dir, decodedTarget(rel.target));
    if (path) found.push(path);
  }
  return found;
}
/** A color map as a string, so two maps that say the same are the same. */
const mapKey = (map: Record<string, string>): string => Object.entries(map).sort(([a], [b]) => (a < b ? -1 : 1)).join(";");

const notPptx = () => new SheetFileError("This file isn't a valid .pptx", "invalid");
const clampSide = (n: number | undefined, fallback: number) => (n === undefined ? fallback : Math.min(DECK_MAX_SIDE, Math.max(DECK_MIN_SIDE, n)));

/** Reads a presentation into slides. Rejects with a SheetFileError for a file it declines. */
export async function parseDeckPreview(bytes: Uint8Array, name: string): Promise<DeckPreviewData> {
  if (/\.ppt$/i.test(name)) throw new SheetFileError("Old .ppt files can't be previewed", "invalid");
  // Every part is listed and none is inflated until it is asked for.
  const zip = openZip(bytes, DECK_ZIP, () => false, () => true);
  const text = async (path: string | undefined): Promise<string | undefined> => {
    const data = path && zip.has(path) ? await zip.read(path) : undefined;
    return data ? decodePart(data) : undefined;
  };
  const events = { left: DECK_MAX_EVENTS };
  const spend = new Spend(events);
  /** A small part: damage in it, or a size past the caps, costs the deck its looks, not its slides. */
  const side = async <T>(path: string | undefined, read: (sc: Scanner, xml: string) => T, onMissing?: () => void): Promise<T | undefined> => {
    try {
      const xml = await text(path);
      if (xml === undefined) {
        onMissing?.();
        return undefined;
      }
      const own = { left: Math.min(DECK_MAX_SIDE_EVENTS, events.left) };
      const start = own.left;
      try {
        return read(new Scanner(xml, own), xml);
      } finally {
        events.left -= Math.min(events.left, start - own.left);
      }
    } catch (e) {
      if (e instanceof Cut || e instanceof Damaged || e instanceof SheetFileError) {
        spend.cut = true;
        return undefined;
      }
      throw e;
    }
  };
  const relsOf = async (part: string) => {
    const slash = part.lastIndexOf("/");
    return (await side(`${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`, readRels)) ?? new Map<string, Rel>();
  };

  const root = await side("_rels/.rels", readRels);
  const target = root && relOfType(root, "officeDocument");
  const main = (target && partPath("", target)) || "ppt/presentation.xml";
  if (!zip.has(main)) throw notPptx();
  const dir = main.slice(0, main.lastIndexOf("/"));
  const presRels = await relsOf(main);

  // The presentation: the slide size, the slides in order, the default text style.
  const defStyle = newStyle();
  let cx = 9_144_000;
  let cy = 6_858_000;
  /** The number of the first slide listed: a deck may start at another than 1. */
  let number = 1;
  const slideIds: string[] = [];
  /** Slides are missing: the read stopped before the last one. */
  let stopped = false;
  let listed = false;
  // The presentation part itself: one too large to open says so (it is not "damaged"), and one that is not XML is not a deck.
  const presXml = await text(main);
  if (presXml === undefined) throw notPptx();
  try {
    const sc = new Scanner(presXml, { left: DECK_MAX_SIDE_EVENTS });
    if (!openRoot(sc, "p:presentation")) throw new Damaged();
    number = intAttr(sc.attr("firstSlideNum"), 0, DECK_MAX_FIRST_NUMBER, 1)!;
    eachChild(sc, (n) => {
      if (n === "p:sldSz") {
        cx = clampSide(intAttr(sc.attr("cx"), 0, DECK_MAX_SIDE * 2), cx);
        cy = clampSide(intAttr(sc.attr("cy"), 0, DECK_MAX_SIDE * 2), cy);
      } else if (n === "p:sldIdLst") {
        eachChild(sc, (m) => {
          const rid = m === "p:sldId" ? sc.attr("r:id") : undefined;
          if (rid) {
            if (slideIds.length < DECK_MAX_SLIDES) slideIds.push(rid);
            else {
              spend.cut = true;
              stopped = true;
            }
          }
        });
        listed = true;
        return Walk.Done;
      } else if (n === "p:defaultTextStyle") {
        readListStyle(sc, defStyle);
        return Walk.Done;
      }
    });
  } catch (e) {
    if (e instanceof Damaged) throw notPptx();
    if (!(e instanceof Cut)) throw e;
    spend.cut = true;
    // A read cut inside the list of slides may have lost some of them, and one cut after it has not.
    if (!listed) stopped = true;
  }

  const layers: Shape[][] = [];
  const uses = new ImageUses();
  const title = { plain: "" };
  const ctx: LayerCtx = { spend, uses, defStyle, layers, title };
  const themes = new Map<string, Theme>();
  const masters = new Map<string, Master | null>();
  const layouts = new Map<string, Layout | null>();

  const masterOf = async (path: string): Promise<Master | null> => {
    if (masters.has(path)) return masters.get(path)!;
    if (masters.size >= DECK_MAX_MASTERS) {
      spend.cut = true;
      return null;
    }
    const rels = await relsOf(path);
    const themePath = targetOf(rels, "theme", path.slice(0, path.lastIndexOf("/")));
    let theme = themePath ? themes.get(themePath) : undefined;
    if (!theme) {
      theme = (await side(themePath, (sc) => (openRoot(sc, "a:theme") ? readTheme(sc) : undefined))) ?? emptyTheme();
      // A picture among the theme's fills is named by the theme's own relationships, not by those of the slide that uses the style.
      const pictures = [...theme.fills, ...theme.bgFills].filter((f) => f?.k === "pic");
      if (themePath && pictures.length) {
        const from = { rels: await relsOf(themePath), dir: themePath.slice(0, themePath.lastIndexOf("/")), theme: true as const };
        for (const f of pictures) f.from = from;
      }
      if (themePath) themes.set(themePath, theme);
    }
    const t = theme;
    const m = (await side(path, (sc, xml) => (openRoot(sc, "p:sldMaster") ? readMaster(sc, xml, ctx, t, rels, path) : undefined))) ?? null;
    masters.set(path, m);
    return m;
  };
  /** A layout is read once, with its relationships, however many slides use it. */
  const read = new Map<string, Found | null>();
  const layoutOf = async (path: string): Promise<Found | null> => {
    if (read.has(path)) return read.get(path)!;
    const result = await readLayoutOf(path);
    read.set(path, result);
    return result;
  };
  const readLayoutOf = async (path: string): Promise<Found | null> => {
    const rels = await relsOf(path);
    const masterPath = targetOf(rels, "slideMaster", path.slice(0, path.lastIndexOf("/")));
    const master = masterPath ? await masterOf(masterPath) : null;
    if (!master) return null;
    if (!layouts.has(path)) {
      if (layouts.size >= DECK_MAX_LAYOUTS) {
        spend.cut = true;
        layouts.set(path, null);
      } else layouts.set(path, (await side(path, (sc, xml) => (openRoot(sc, "p:sldLayout") ? readLayout(sc, xml, ctx, master, rels, path) : undefined))) ?? null);
    }
    const layout = layouts.get(path);
    return layout ? { layout, master, path, masterPath: masterPath! } : null;
  };

  /**
   * A layer of a master or a layout as a slide with the color map `map` shows it: the layer as it was read when that is the map
   * it was read with, else the layer read again under the map, once for each pair of a part and a map and no more than the deck may have.
   */
  const variants = new Map<string, number>();
  const layerFor = async (layer: number, path: string, theme: Theme, readWith: Record<string, string>, map: Record<string, string>, master: Master, ofLayout: boolean): Promise<number> => {
    const want = mapKey(map);
    if (layer < 0 || want === mapKey(readWith)) return layer;
    const key = `${path}\n${want}`;
    const had = variants.get(key);
    if (had !== undefined) return had;
    if (variants.size >= DECK_MAX_LAYER_VARIANTS) return layer;
    const rels = await relsOf(path);
    const again = await side(path, (sc) => (openRoot(sc, ofLayout ? "p:sldLayout" : "p:sldMaster") ? readLayerAgain(sc, ctx, theme, map, rels, path, master.styles, ofLayout ? master.phs : undefined) : undefined));
    const at = again ?? layer;
    variants.set(key, at);
    return at;
  };

  const slides: Slide[] = [];
  /** What the layers and backgrounds the slides show said of themselves. */
  const shown = new Set<Said>();
  /** The comments parts looked into, each once, so that a deck of a thousand slides is not a thousand reads. */
  const comments = new Set<string>();
  /** Whether a comments part holds a comment (legacy `p:cm`, modern `p188:cm`): one that cannot be read may hold anything. */
  const hasComment = async (path: string): Promise<boolean> => {
    try {
      const xml = await text(path);
      if (xml === undefined) return false;
      const sc = new Scanner(xml, { left: DECK_MAX_SIDE_EVENTS });
      while (sc.next()) if (sc.type === 1 && /:cm$/.test(sc.name)) return true;
      return sc.depth !== 0;
    } catch (e) {
      if (e instanceof Cut || e instanceof Damaged || e instanceof SheetFileError) return true;
      throw e;
    }
  };
  for (const [at, rid] of slideIds.entries()) {
    if (spend.exhausted) {
      spend.cut = true;
      stopped = true;
      break;
    }
    const slidePath = presRels.get(rid) && !presRels.get(rid)!.external ? partPath(dir, presRels.get(rid)!.target) : undefined;
    const xml = await text(slidePath);
    if (!slidePath || xml === undefined) {
      // A slide the presentation lists and the file does not hold: the deck is not all there, and says so.
      spend.cut = true;
      continue;
    }
    const rels = await relsOf(slidePath);
    const sdir = slidePath.slice(0, slidePath.lastIndexOf("/"));
    const layoutPath = targetOf(rels, "slideLayout", sdir);
    const found = layoutPath ? await layoutOf(layoutPath) : null;
    const slide = await readSlide(xml, slidePath, rels, found, ctx, number + at);
    // A slide that cannot show its master and layout within the deck's draws is not kept without them: the deck stops before it.
    if (!slide) {
      stopped = true;
      break;
    }
    // A slide's number is its place in the deck's list: the same as its place here, unless the deck starts elsewhere or a slide before it is missing.
    if (number + at !== slides.length + 1) slide.number = number + at;
    const notesPath = targetOf(rels, "notesSlide", sdir);
    if (notesPath) {
      // The notes have a budget of their own: text past it is cut and says so (notes.ts), so a page with no room left is still read.
      // Notes the slide points to that the file does not hold are notes the page cannot show: the deck says it is not all there.
      const notes = await side(notesPath, (sc) => (openRoot(sc, "p:notes") ? readNotes(sc, spend) : undefined), () => void (spend.cut = true));
      if (notes) slide.notes = notes;
    }
    // Comments made on the slide are not shown: said, when there is one.
    for (const target of commentParts(rels, sdir)) {
      if (comments.has(target)) continue;
      comments.add(target);
      if (comments.size > DECK_MAX_SIDE_PARTS) spend.omit("comments");
      else if (await hasComment(target)) spend.omit("comments");
    }
    slides.push(slide);
  }

  // The pictures the deck uses, each read once, each only if it is one a browser draws safely.
  const images: DeckPreviewData["images"] = [];
  let spent = 0;
  let pixels = 0;
  for (const [part, list] of uses.parts) {
    const { image, what } = await loadImage(zip, part, spent);
    // Each part counts once, in the order the deck first uses it, against what all the pictures together may ask a browser to decode.
    if (image && pixels + image.w * image.h > DECK_MAX_IMAGES_TOTAL_PIXELS) {
      for (const use of list) {
        use.said.left.add("images");
        use.unshown("tooLarge");
      }
    } else if (image) {
      spent += image.bytes.length;
      pixels += image.w * image.h;
      images.push(image);
      for (const use of list) use.at(images.length - 1);
    } else for (const use of list) use.unshown(what);
  }
  for (const { left, simpler } of shown) {
    for (const k of left) spend.omit(k);
    if (simpler) spend.said.simpler = true;
  }
  const { said } = spend;
  return { cx, cy, slides, layers, images, cut: spend.cut, left: LEFT_KINDS.filter((k) => said.left.has(k)), ...(said.simpler ? { simpler: true as const } : {}), ...(stopped ? { stopped: true as const } : {}) };

  async function readSlide(xml: string, path: string, rels: Map<string, Rel>, found: Found | null, c: LayerCtx, number: number): Promise<Slide | null> {
    const master = found?.master;
    const theme = master?.theme ?? emptyTheme();
    // The slide may override the layout's color map (`p:clrMapOvr`).
    const map = readClrMap(xml, found ? found.layout.map : { bg1: "lt1", tx1: "dk1", bg2: "lt2", tx2: "dk2" });
    const slideTitle = { plain: "" };
    const env: ReadEnv = {
      spend: c.spend,
      theme,
      pal: { scheme: theme.scheme, map },
      rels,
      dir: path.slice(0, path.lastIndexOf("/")),
      uses: c.uses,
      defStyle: c.defStyle,
      masterStyles: master?.styles ?? { title: newStyle(), body: newStyle(), other: newStyle() },
      layout: found?.layout.phs,
      master: master?.phs,
      title: slideTitle,
      number,
    };
    const cs: CSld = { shapes: [] };
    let hidden = false;
    let showMaster = true;
    const own = { left: Math.min(DECK_MAX_SLIDE_EVENTS, events.left) };
    const startEvents = own.left;
    c.spend.begin(DECK_MAX_SHAPES);
    guarded(c.spend, () => {
      const sc = new Scanner(xml, own);
      if (!openRoot(sc, "p:sld")) throw new Damaged();
      hidden = sc.attr("show") === "0" || sc.attr("show") === "false";
      const sm = sc.attr("showMasterSp");
      showMaster = sm !== "0" && sm !== "false";
      eachChild(sc, (name) => {
        if (name === "p:cSld") {
          readCSld(sc, env, cs);
          return Walk.Done;
        }
        unknownBeside(c.spend, name);
      });
    });
    events.left -= Math.min(events.left, startEvents - own.left);
    // What the slide draws is spent from the deck's draws in units: its own shapes first, then those of the layers it shows.
    if (!c.spend.show(cs.shapes.reduce((n, s) => n + drawnWeight(s), 0))) {
      c.spend.cut = true;
      return null;
    }
    const slide: Slide = { title: slideTitle.plain, layers: [], shapes: cs.shapes };
    if (hidden) slide.hidden = true;
    // Background: the slide's own, else its layout's, else its master's.
    // An inherited background is made again through the slide's own color map when it overrides the layout's.
    const remapped = !!found && map !== found.layout.map;
    const inherited = remapped ? (found!.layout.bg ? found!.layout.bgAgain : master?.bgAgain)?.(env.pal) : undefined;
    const bg = cs.bg ?? inherited ?? found?.layout.bg ?? master?.bg;
    if (bg) slide.bg = bg;
    if (found && !cs.bg) {
      shown.add(found.layout.said.bg);
      if (!found.layout.bg) shown.add(found.master.said.bg);
    }
    // What the slide shows of its master and layout: each counted by what its shapes weigh.
    if (found && showMaster) {
      // What a slide shows of them goes through its own color map, so a slide whose map is not the one they were read with has them read again.
      const wanted = [
        found.layout.showMaster ? await layerFor(master!.layer, found.masterPath, theme, master!.map, map, master!, false) : -1,
        await layerFor(found.layout.layer, found.path, theme, found.layout.map, map, master!, true),
      ].filter((i) => i >= 0);
      for (const i of wanted) {
        if (!c.spend.show(layerWeight(layers[i]))) {
          c.spend.cut = true;
          return null;
        }
        slide.layers.push(i);
      }
      // By the part and not by its layer: one whose only shape could not be drawn has no layer, and still says so.
      shown.add(found.layout.said.shapes);
      if (found.layout.showMaster) shown.add(found.master.said.shapes);
    }
    return slide;
  }
}
