// The styles of a document: each style's own paragraph and run looks and the
// style it is based on, resolved on demand along that chain. The chain is
// followed to a depth and never twice, so a style based on itself, or on a
// loop of styles, ends instead of spinning.
import { unescapeUpTo } from "../filePreview/unescape";
import { DOC_PREVIEW_MAX_STYLE_DEPTH, DOC_PREVIEW_MAX_STYLES } from "./limits";
import { eachChild, isOn, Walk } from "../filePreview/walk";
import { mergeP, mergeR, readPPr, readRPr, type PProps, type RProps } from "./props";
import type { Scanner } from "../filePreview/xml";

type RawStyle = { name: string; basedOn?: string; p: PProps; r: RProps };
export type ResolvedStyle = { p: PProps; r: RProps; name: string };

export class Styles {
  private raw = new Map<string, RawStyle>();
  private done = new Map<string, ResolvedStyle>();
  private paragraphs = new Map<string, ResolvedStyle>();
  /** `w:docDefaults`: what every paragraph and run has before any style says otherwise. */
  private defaults: { p: PProps; r: RProps } = { p: {}, r: {} };
  /** The paragraph style a paragraph with no style has (Normal): `w:default="1"`. */
  private defaultParagraph: string | undefined;
  /** Styles were left out for want of room; `lost` says a paragraph or run asked for one of them. */
  private over = false;
  lost = false;

  /** Reads the styles part; the scanner is at its start. */
  static read(sc: Scanner): Styles {
    const styles = new Styles();
    while (sc.next()) {
      if (sc.type !== 1) continue;
      if (sc.name === "w:docDefaults") {
        eachChild(sc, (name) => {
          if (name !== "w:rPrDefault" && name !== "w:pPrDefault") return;
          eachChild(sc, (n) => {
            if (name === "w:rPrDefault" && n === "w:rPr") readRPr(sc, styles.defaults.r);
            else if (name === "w:pPrDefault" && n === "w:pPr") readPPr(sc, styles.defaults.p);
            else return;
            return Walk.Done;
          });
          return Walk.Done;
        });
        continue;
      }
      if (sc.name !== "w:style") continue;
      if (styles.raw.size >= DOC_PREVIEW_MAX_STYLES) {
        styles.over = true;
        break;
      }
      const id = sc.attr("w:styleId");
      if (id && sc.attr("w:type") === "paragraph" && sc.attr("w:default") !== undefined && isOn(sc.attr("w:default")) && styles.defaultParagraph === undefined) styles.defaultParagraph = id;
      const style: RawStyle = { name: "", p: {}, r: {} };
      eachChild(sc, (name) => {
        if (name === "w:name") style.name = unescapeUpTo(sc.attr("w:val") ?? "", 100);
        else if (name === "w:basedOn") style.basedOn = sc.attr("w:val");
        else if (name === "w:pPr") {
          readPPr(sc, style.p);
          return Walk.Done;
        } else if (name === "w:rPr") {
          readRPr(sc, style.r);
          return Walk.Done;
        }
      });
      if (id && !styles.raw.has(id)) styles.raw.set(id, style);
    }
    return styles;
  }

  /** What a paragraph in style `id` looks like: the document's defaults, the default style (Normal) when it names none, then the style. */
  paragraph(id: string | undefined): ResolvedStyle {
    const key = id ?? "";
    const known = this.paragraphs.get(key);
    if (known) return known;
    const base = this.resolve(id ?? this.defaultParagraph);
    const resolved = { p: mergeP(this.defaults.p, base.p), r: mergeR(this.defaults.r, base.r), name: base.name };
    this.paragraphs.set(key, resolved);
    return resolved;
  }

  /** The style with its ancestors' looks under its own. An id the file does not define resolves to nothing at all. */
  resolve(id: string | undefined): ResolvedStyle {
    if (!id) return { p: {}, r: {}, name: "" };
    const known = this.done.get(id);
    if (known) return known;
    const chain: RawStyle[] = [];
    const seen = new Set<string>();
    for (let at: string | undefined = id; at && !seen.has(at) && chain.length < DOC_PREVIEW_MAX_STYLE_DEPTH; ) {
      seen.add(at);
      const style = this.raw.get(at);
      if (!style) {
        if (this.over) this.lost = true;
        break;
      }
      chain.push(style);
      at = style.basedOn;
    }
    let p: PProps = {};
    let r: RProps = {};
    for (const style of chain.reverse()) {
      p = mergeP(p, style.p);
      r = mergeR(r, style.r);
    }
    const resolved = { p, r, name: this.raw.get(id)?.name ?? "" };
    this.done.set(id, resolved);
    return resolved;
  }
}

/** The heading level a style's name or id spells (1 to 6), or undefined. */
export function headingOf(id: string | undefined, name: string): number | undefined {
  const m = /^heading ?([1-9])$/i.exec(name) ?? /^heading([1-9])$/i.exec(id ?? "");
  if (m) return Math.min(6, Number(m[1]));
  return /^title$/i.test(name) || /^title$/i.test(id ?? "") ? 1 : undefined;
}
