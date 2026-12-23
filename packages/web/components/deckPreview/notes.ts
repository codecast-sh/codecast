// The speaker notes of a slide: the text of the notes page's body placeholder, one line a paragraph.
import { unescapeUpTo } from "../filePreview/unescape";
import { eachChild, Walk } from "../filePreview/walk";
import type { Scanner } from "../filePreview/xml";
import { DECK_MAX_NOTE_CHARS } from "./limits";
import { readNv } from "./shapes";
import type { Spend } from "./spend";

/** Reads the notes page the scanner has just opened (`p:notes`); undefined when it holds no text. */
export function readNotes(sc: Scanner, spend: Spend): string | undefined {
  let room = Math.min(DECK_MAX_NOTE_CHARS, spend.noteRoom());
  const lines: string[] = [];
  const shape = (): void => {
    let body = false;
    eachChild(sc, (name) => {
      if (name === "p:nvSpPr") {
        const nv = readNv(sc);
        body = nv.ph?.type === "body";
        return Walk.Done;
      }
      if (name === "p:txBody" && body) {
        eachChild(sc, (n) => {
          if (n !== "a:p") return;
          let line = "";
          eachChild(sc, (m) => {
            if (m === "a:r" || m === "a:fld") {
              eachChild(sc, (k) => {
                if (k !== "a:t") return;
                if (room > 0) {
                  const t = unescapeUpTo(sc.text(), room - line.length);
                  line += t;
                } else sc.text();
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
    });
  };
  eachChild(sc, (name) => {
    if (name === "p:cSld" || name === "p:spTree") return Walk.Into;
    if (name === "p:sp") {
      shape();
      return Walk.Done;
    }
  });
  const text = lines.join("\n").trim();
  if (!text) return undefined;
  spend.spendNotes(text.length);
  return text;
}
