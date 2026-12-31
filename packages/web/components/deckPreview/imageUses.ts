// The places a deck uses a picture, so that each picture is read once and every use is patched to it (or turned
// into a placeholder that says why it is not drawn). A part used by ten thousand shapes is one picture, and each
// use is capped (spend.use) because each is an element.
import { decodedTarget, partPath, type Rel } from "../filePreview/parts";
import type { ImageUnshown } from "../filePreview/images";
import { DECK_MAX_IMAGES } from "./limits";
import type { Said, Spend } from "./spend";

/** `said` is where a use that is not drawn says so: the pictures are read last, after every slide and layer. */
export type Use = { said: Said; at(index: number): void; unshown(what: ImageUnshown | "linked"): void };

export class ImageUses {
  /** The uses of each picture part, in the order the deck meets them. */
  parts = new Map<string, Use[]>();

  /** The part a relationship names, whether it is outside the file, and whether this use is kept: a deck with more pictures or uses than are kept shows the rest as placeholders. */
  find(spend: Spend, rels: Map<string, Rel>, dir: string, rid: string | undefined): { part?: string; linked?: boolean } {
    const rel = rid === undefined ? undefined : rels.get(rid);
    if (!rel) return {};
    if (rel.external) return { linked: true };
    const part = partPath(dir, decodedTarget(rel.target));
    if (!part) return {};
    if (!this.parts.has(part) && this.parts.size >= DECK_MAX_IMAGES) {
      spend.cut = true;
      return {};
    }
    return spend.use() ? { part } : {};
  }

  add(part: string, use: Use): void {
    const list = this.parts.get(part);
    if (list) list.push(use);
    else this.parts.set(part, [use]);
  }
}
