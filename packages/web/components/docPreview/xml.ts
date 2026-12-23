// A pull reader for the XML of a document part. The part is hostile input: it
// can be 47 MB of empty tags, of `&lt;`, or of elements nested a million deep.
// So nothing is collected whole: the reader steps from tag to tag with indexOf,
// counts every tag against a budget as it goes (past it, it throws `Cut` and
// the caller keeps the whole blocks it has), never follows nesting itself
// (depth is a number, not a stack), and hands text out as a slice that the
// caller cuts before it unescapes. No pattern here backtracks.
import { DOC_PREVIEW_MAX_TAG_CHARS } from "./limits";

/** The budget ran out: the caller stops at the last whole block and says the rest is not shown. */
export class Cut extends Error {}
/** The part is not XML a reader can step through (a tag that never ends, a tag the size of the part). */
export class Damaged extends Error {}

/** Tags a reader may still step over. One budget is shared by every part of a document. */
export type Events = { left: number };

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

  constructor(private readonly xml: string, private readonly events: Events) {}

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
      const limit = Math.min(xml.length, lt + DOC_PREVIEW_MAX_TAG_CHARS);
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
    for (const q of ['"', "'"]) {
      const needle = `${name}=${q}`;
      for (let i = tag.indexOf(needle); i >= 0; i = tag.indexOf(needle, i + 1)) {
        const before = tag.charCodeAt(i - 1);
        if (before === 32 || before === 9 || before === 10 || before === 13) {
          const end = tag.indexOf(q, i + needle.length);
          return end < 0 ? undefined : tag.slice(i + needle.length, end);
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

  /** After an opening tag that is not empty: the raw text up to the next tag (still escaped, and as long as the part has it), leaving the closing tag to be found by `next()`. */
  text(): string {
    if (this.empty) return "";
    const lt = this.xml.indexOf("<", this.at);
    const end = lt < 0 ? this.xml.length : lt;
    const raw = this.xml.slice(this.at, end);
    this.at = end;
    return raw;
  }
}
