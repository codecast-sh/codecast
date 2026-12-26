// What a master or a layout says about its placeholders, kept once and looked up by every slide that uses it:
// the position, the box's properties, the list style and the look of the shape. A slide's placeholder takes
// what it does not say itself from its layout's, which takes what it does not say from the master's.
import type { SFill, SLine } from "./fill";
import type { Box } from "./model";
import type { BodyProps } from "./text";
import type { Style } from "./textStyle";

export type PhInfo = { box?: Box; body: BodyProps; lst: Style; fill?: SFill | null; ln?: SLine };
/** The placeholders of a part, by `idx:N` and by `type:name`. */
export type PhMap = Map<string, PhInfo>;
export type PhRef = { type: string; idx?: number };

const MAX_PH = 200;

/** The type a placeholder has when it names none: a content placeholder. */
export const typeOf = (t: string | undefined) => t ?? "obj";

/** Which of the master's styles and placeholders a placeholder type takes after. */
export function masterType(t: string): "title" | "body" | "dt" | "ftr" | "sldNum" {
  if (t === "title" || t === "ctrTitle") return "title";
  if (t === "dt" || t === "ftr" || t === "sldNum") return t;
  return "body";
}

/** Notes a placeholder in a layout or master. A part that holds more than a deck can use keeps the first ones. */
export function record(map: PhMap, ref: PhRef, info: PhInfo): void {
  if (map.size >= MAX_PH) return;
  if (ref.idx !== undefined && !map.has(`idx:${ref.idx}`)) map.set(`idx:${ref.idx}`, info);
  if (!map.has(`type:${ref.type}`)) map.set(`type:${ref.type}`, info);
}

/** The placeholder of a layout a slide's placeholder takes after: by idx first, then by type. */
export function findIn(map: PhMap | undefined, ref: PhRef): PhInfo | undefined {
  if (!map) return undefined;
  const alt = ref.type === "ctrTitle" ? "title" : ref.type === "title" ? "ctrTitle" : undefined;
  return (ref.idx !== undefined ? map.get(`idx:${ref.idx}`) : undefined) ?? map.get(`type:${ref.type}`) ?? (alt ? map.get(`type:${alt}`) : undefined);
}

/** The placeholder of a master a placeholder takes after, by the kind it is. */
export function findInMaster(map: PhMap | undefined, ref: PhRef): PhInfo | undefined {
  return map?.get(`type:${masterType(ref.type)}`) ?? (masterType(ref.type) === "body" ? map?.get("type:obj") : undefined);
}
