// A pull reader for the XML of a document part. The part is hostile input: it
// can be 47 MB of empty tags, of `&lt;`, or of elements nested a million deep.
// So nothing is collected whole: the reader steps from tag to tag with indexOf,
// counts every tag against a budget as it goes (past it, it throws `Cut` and
// the caller keeps the whole blocks it has), never follows nesting itself
// (depth is a number, not a stack), and hands text out as a slice that the
// caller cuts before it unescapes. No pattern here backtracks.
import { PREVIEW_MAX_TAG_CHARS } from "./limits";

/** The budget ran out: the caller stops at the last whole block and says the rest is not shown. */
export class Cut extends Error {}
/** The part is not XML a reader can step through (a tag that never ends, a tag the size of the part). */
export class Damaged extends Error {}

/** Tags a reader may still step over. One budget is shared by every part of a document. */
export type Events = { left: number };

/** The namespaces a document reader knows, by address (transitional and strict), and the prefix this reader spells each with. */
const KNOWN_NAMESPACES: Record<string, string> = {
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main": "w",
  "http://purl.oclc.org/ooxml/wordprocessingml/main": "w",
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships": "r",
  "http://purl.oclc.org/ooxml/officeDocument/relationships": "r",
  "http://schemas.openxmlformats.org/presentationml/2006/main": "p",
  "http://purl.oclc.org/ooxml/presentationml/main": "p",
  "http://schemas.openxmlformats.org/officeDocument/2006/math": "m",
  "http://purl.oclc.org/ooxml/officeDocument/math": "m",
  "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing": "wp",
  "http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing": "wp",
  "http://schemas.openxmlformats.org/drawingml/2006/main": "a",
  "http://purl.oclc.org/ooxml/drawingml/main": "a",
  "http://schemas.openxmlformats.org/drawingml/2006/chart": "c",
  "http://purl.oclc.org/ooxml/drawingml/chart": "c",
  "http://schemas.openxmlformats.org/drawingml/2006/diagram": "dgm",
  "http://purl.oclc.org/ooxml/drawingml/diagram": "dgm",
  "http://schemas.microsoft.com/office/drawing/2014/chartex": "cx",
  "http://schemas.openxmlformats.org/markup-compatibility/2006": "mc",
  "urn:schemas-microsoft-com:vml": "v",
  "urn:schemas-microsoft-com:office:office": "o",
  // The package's relationships are read without a prefix.
  "http://schemas.openxmlformats.org/package/2006/relationships": "",
};

/** Which prefix a part spells each namespace with, when it is not the one this reader reads: python's `ns0`, a strict document's, a default namespace. */
class Spelling {
  private to = new Map<string, string>();
  /** For each namespace, the other prefixes the part spells it with (the prefix this reader uses is tried first, as written). */
  private from = new Map<string, string[]>();
  private fallback = "";

  /** Reads the `xmlns` declarations of the part's root tag, or undefined when they are the ones this reader spells (the usual file). */
  static of(xml: string): Spelling | undefined {
    let at = 0;
    let lt = -1;
    for (let hops = 0; hops < 64; hops++) {
      lt = xml.indexOf("<", at);
      if (lt < 0) return undefined;
      const c = xml.charCodeAt(lt + 1);
      if (c !== 33 && c !== 63) break;
      const end = xml.startsWith("<!--", lt) ? xml.indexOf("-->", lt + 4) : xml.indexOf(c === 63 ? "?>" : ">", lt + 2);
      if (end < 0) return undefined;
      at = end + 1;
      lt = -1;
    }
    if (lt < 0) return undefined;
    const gt = xml.indexOf(">", lt);
    if (gt < 0 || gt - lt > PREVIEW_MAX_TAG_CHARS) return undefined;
    const tag = xml.slice(lt, gt);
    const spelling = new Spelling();
    let any = false;
    for (let i = tag.indexOf(" xmlns", 0), seen = 0; i >= 0 && seen < 200; i = tag.indexOf(" xmlns", i + 1), seen++) {
      const eq = tag.indexOf("=", i);
      const q = eq < 0 ? "" : tag[eq + 1];
      if (q !== '"' && q !== "'") continue;
      const close = tag.indexOf(q, eq + 2);
      if (close < 0) break;
      const prefix = tag.slice(i + 6, eq).replace(/^:/, "");
      const canon = KNOWN_NAMESPACES[tag.slice(eq + 2, close)];
      if (prefix === "" && tag[i + 6] !== "=") continue;
      if (prefix === "") {
        // The default namespace: its elements carry no prefix.
        if (canon) {
          spelling.fallback = canon;
          any = true;
        }
      } else if (canon !== undefined && canon !== prefix) {
        spelling.to.set(prefix, canon);
        if (canon) spelling.from.set(canon, [...(spelling.from.get(canon) ?? []), prefix]);
        any = true;
      }
    }
    return any ? spelling : undefined;
  }

  element(name: string): string {
    const colon = name.indexOf(":");
    if (colon < 0) return this.fallback ? `${this.fallback}:${name}` : name;
    const mapped = this.to.get(name.slice(0, colon));
    if (mapped === undefined) return name;
    return mapped === "" ? name.slice(colon + 1) : mapped + name.slice(colon);
  }

  /** The other spellings of an attribute's name in this part, for a part that spells one namespace with more than one prefix. */
  attributes(name: string): string[] {
    const colon = name.indexOf(":");
    if (colon < 0) return [];
    return (this.from.get(name.slice(0, colon)) ?? []).map((actual) => actual + name.slice(colon));
  }
}

const QUOTE_D = 34;
const QUOTE_S = 39;
const GT = 62;

export class Scanner {
  /** What the last `next()` found: `1` an opening tag (`empty` says it closes itself), `2` a closing tag. */
  type: 0 | 1 | 2 = 0;
  name = "";
  empty = false;
  /** Where the last tag's text lies in the part. */
  from = 0;
  to = 0;
  /** Tags opened and not yet closed, as the part spells them. */
  depth = 0;
  private at = 0;
  private readonly spelling: Spelling | undefined;

  constructor(private readonly xml: string, private readonly events: Events) {
    this.spelling = Spelling.of(xml);
  }

  /** Steps to the next opening or closing tag; false at the end of the part. Comments, declarations and processing instructions are stepped over. */
  next(): boolean {
    const xml = this.xml;
    for (;;) {
      const lt = xml.indexOf("<", this.at);
      if (lt < 0) {
        this.type = 0;
        this.at = xml.length;
        return false;
      }
      if (--this.events.left < 0) throw new Cut();
      const c = xml.charCodeAt(lt + 1);
      // `<!--`, `<![CDATA[`, `<!DOCTYPE`, and `<?xml ...?>`.
      if (c === 33 || c === 63) {
        let end: number;
        if (c === 33 && xml.startsWith("<!--", lt)) end = xml.indexOf("-->", lt + 4) + 3;
        else if (c === 33 && xml.startsWith("<![CDATA[", lt)) end = xml.indexOf("]]>", lt + 9) + 3;
        else if (c === 63) end = xml.indexOf("?>", lt + 2) + 2;
        else end = xml.indexOf(">", lt + 2) + 1;
        // A construct that never ends swallows the rest of the part, which is the end of what can be read.
        if (end <= lt + 2) throw new Damaged();
        this.at = end;
        continue;
      }
      // The end of the tag: the first `>` outside quotes, within the longest tag a reader accepts.
      const limit = Math.min(xml.length, lt + PREVIEW_MAX_TAG_CHARS);
      let quote = 0;
      let gt = -1;
      for (let i = lt + 1; i < limit; i++) {
        const ch = xml.charCodeAt(i);
        if (quote) {
          if (ch === quote) quote = 0;
        } else if (ch === QUOTE_D || ch === QUOTE_S) quote = ch;
        else if (ch === GT) {
          gt = i;
          break;
        }
      }
      if (gt < 0) throw new Damaged();
      const closing = c === 47;
      let nameEnd = lt + (closing ? 2 : 1);
      while (nameEnd < gt) {
        const ch = xml.charCodeAt(nameEnd);
        if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47) break;
        nameEnd++;
      }
      this.name = xml.slice(lt + (closing ? 2 : 1), nameEnd);
      if (this.spelling) this.name = this.spelling.element(this.name);
      this.from = lt;
      this.to = gt + 1;
      this.at = gt + 1;
      this.type = closing ? 2 : 1;
      this.empty = !closing && xml.charCodeAt(gt - 1) === 47;
      if (closing) this.depth--;
      else if (!this.empty) this.depth++;
      return true;
    }
  }

  /** The value of an attribute of the tag the last `next()` found, as the part wrote it (still escaped); undefined when it has none. */
  attr(name: string): string | undefined {
    const tag = this.xml.slice(this.from, this.to);
    // The name as the caller spells it, then every other prefix the part gives its namespace: a prefix the part binds right is never replaced.
    for (const spelled of this.spelling ? [name, ...this.spelling.attributes(name)] : [name]) {
      for (const q of ['"', "'"]) {
        const needle = `${spelled}=${q}`;
        for (let i = tag.indexOf(needle); i >= 0; i = tag.indexOf(needle, i + 1)) {
          const before = tag.charCodeAt(i - 1);
          if (before === 32 || before === 9 || before === 10 || before === 13) {
            const end = tag.indexOf(q, i + needle.length);
            return end < 0 ? undefined : tag.slice(i + needle.length, end);
          }
        }
      }
    }
    return undefined;
  }

  /** After an opening tag that is not empty: steps over everything inside it, through its closing tag. */
  skip(): void {
    if (this.empty) return;
    const target = this.depth - 1;
    while (this.depth > target) if (!this.next()) return;
  }

  /**
   * After an opening tag that is not empty: the raw text of the element (still escaped, and as long as the part has it),
   * leaving its closing tag to be found by `next()`. A comment inside the text is stepped over and a CDATA section is part
   * of it (with its `&` escaped, so that the caller's unescape gives it back as written).
   */
  text(): string {
    if (this.empty) return "";
    const xml = this.xml;
    let out = "";
    for (let hops = 0; ; hops++) {
      const lt = xml.indexOf("<", this.at);
      const end = lt < 0 ? xml.length : lt;
      out += xml.slice(this.at, end);
      this.at = end;
      if (lt < 0 || hops >= 64) return out;
      const comment = xml.startsWith("<!--", lt);
      if (!comment && !xml.startsWith("<![CDATA[", lt)) return out;
      if (--this.events.left < 0) throw new Cut();
      const close = xml.indexOf(comment ? "-->" : "]]>", lt + (comment ? 4 : 9));
      if (close < 0) throw new Damaged();
      if (!comment) out += xml.slice(lt + 9, close).replaceAll("&", "&amp;");
      this.at = close + 3;
    }
  }
}
