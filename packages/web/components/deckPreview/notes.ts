// The speaker notes of a slide: the text of the notes page's body placeholder, one line a paragraph.
import { unescapeUpTo } from "../filePreview/unescape";
import { eachChild, Walk } from "../filePreview/walk";
import type { Scanner } from "../filePreview/xml";
import { DECK_MAX_NOTE_CHARS } from "./limits";
import { readNv } from "./shapes";
import type { Spend } from "./spend";

/** What a notes page holds beside the notes: the picture of the slide, the slide number and the like are the page's furniture, not notes. */
const FURNITURE = new Set(["sldImg", "sldNum", "dt", "ftr", "hdr"]);

/**
 * Reads the notes page the scanner has just opened (`p:notes`); undefined when it holds no text. Only the body placeholder is the notes:
 * a text box, a picture or a group on the page is something the preview does not show, and the deck says so.
 */
export function readNotes(sc: Scanner, spend: Spend): string | undefined {
  let room = Math.min(DECK_MAX_NOTE_CHARS, spend.noteRoom());
  const lines: string[] = [];
  const shape = (): void => {
    let kind: "body" | "furniture" | "other" = "other";
    eachChild(sc, (name) => {
      if (name === "p:nvSpPr") {
        const nv = readNv(sc);
        kind = nv.ph?.type === "body" ? "body" : nv.ph && FURNITURE.has(nv.ph.type) ? "furniture" : "other";
        return Walk.Done;
      }
      if (name === "p:txBody" && kind === "body") {
        eachChild(sc, (n) => {
          if (n !== "a:p") return;
          let line = "";
          eachChild(sc, (m) => {
            if (m === "a:r" || m === "a:fld") {
              eachChild(sc, (k) => {
                if (k !== "a:t") return;
                if (room > 0) {
                  const limit = room - line.length;
                  const raw = sc.text();
                  const t = unescapeUpTo(raw, limit);
                  // Text cut at what the notes may hold says so.
                  if (t.length >= limit && raw.length > limit) spend.cut = true;
                  line += t;
                } else sc.text(); // no room: the paragraph says so when it ends, below
                return Walk.Done;
              });
              return Walk.Done;
            }
            if (m === "a:br") line += "\n";
          });
          if (room > 0) {
            lines.push(line);
            room -= line.length + 1;
          } else spend.cut = true;
          return Walk.Done;
        });
        return Walk.Done;
      }
      if (name === "p:txBody" && kind === "other") {
        // Words in a text box of the page are notes the preview does not show.
        const target = sc.depth - 1;
        // (An empty `p:txBody` has nothing in it; an empty child inside one must not end the walk, so `empty` is read only here.)
        if (!sc.empty)
          while (sc.depth > target && sc.next()) {
            if (sc.type !== 1) continue;
            // The number of the slide and the date are furniture in a text box too.
            if (sc.name === "a:fld" && /^(slidenum|datetime)/.test(sc.attr("type") ?? "")) sc.skip();
            else if (sc.name === "a:t" && /\S/.test(sc.text())) spend.omit("other");
          }
        return Walk.Done;
      }
    });
  };
  eachChild(sc, (name) => {
    if (name === "p:cSld" || name === "p:spTree") return Walk.Into;
    if (name === "p:sp") {
      shape();
      return Walk.Done;
    }
    // A picture, a table or a group on the page: not notes, and not shown.
    if (name === "p:pic" || name === "p:graphicFrame" || name === "p:grpSp" || name === "p:cxnSp") spend.omit("other");
    else spend.unknown(name);
  });
  const text = lines.join("\n").trim();
  if (!text) return undefined;
  spend.spendNotes(text.length);
  return text;
}
