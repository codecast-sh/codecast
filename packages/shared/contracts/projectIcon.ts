// What a project's icon is, as `projects.icon` stores it: one string with a
// kind prefix, so the field stays a plain optional string and an older client
// that reads it as a name simply draws the default mark.
//
//   glyph:<key>      a key of the Claude profile looks icon set (claudeProfileLook)
//   emoji:<emoji>    one emoji
//   img:<storageId>  an uploaded raster image in Convex storage
//
// The glyph's color is `projects.color`, the same color the default diamond
// wears. Anything that does not parse draws the default. PURE isomorphic data:
// the server validates with it, web and phone parse and draw from it.

import { CLAUDE_PROFILE_ICONS, type ClaudeProfileIcon } from "./claudeProfileLook";

export type ProjectIcon =
  | { kind: "glyph"; icon: ClaudeProfileIcon }
  | { kind: "emoji"; emoji: string }
  | { kind: "image"; storageId: string };

/** The largest an uploaded icon may be. */
export const PROJECT_ICON_MAX_BYTES = 256 * 1024;
/** The raster types an uploaded icon may be. Never SVG: it can carry script. */
export const PROJECT_ICON_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
/** What a stored icon string may span, an emoji with its joiners and modifiers included. */
export const PROJECT_ICON_EMOJI_MAX_UNITS = 16;

// Convex storage ids are 32 lowercase letters and digits; the test backend's carry a
// ";" and an underscore. The shape only keeps markup and paths out of the string,
// the server's look at the stored object is what says the id is real.
const STORAGE_ID = /^[A-Za-z0-9_;-]{6,64}$/;

const isGlyphKey = (v: string): v is ClaudeProfileIcon => (CLAUDE_PROFILE_ICONS as readonly string[]).includes(v);

// The code points an emoji sequence is made of, as ranges rather than a
// unicode-property regex: the phone's JS engine may not know \p{...} or
// Intl.Segmenter, so the grammar below walks code points itself.
const ZWJ = 0x200d;
const VS16 = 0xfe0f;
const KEYCAP = 0x20e3;
const BLACK_FLAG = 0x1f3f4;
const TAG_CANCEL = 0xe007f;
const PICTOGRAPH_SINGLES = new Set([0x00a9, 0x00ae, 0x203c, 0x2049, 0x2122, 0x2139, 0x3030, 0x303d, 0x3297, 0x3299]);
const isPictograph = (cp: number): boolean =>
  (cp >= 0x1f000 && cp <= 0x1faff) || (cp >= 0x2190 && cp <= 0x21ff) || (cp >= 0x2300 && cp <= 0x23ff) || (cp >= 0x25a0 && cp <= 0x27bf) || (cp >= 0x2900 && cp <= 0x297f) || (cp >= 0x2b00 && cp <= 0x2bff) || PICTOGRAPH_SINGLES.has(cp);
const isKeycapBase = (cp: number): boolean => cp === 0x23 || cp === 0x2a || (cp >= 0x30 && cp <= 0x39);
const isSkinTone = (cp: number): boolean => cp >= 0x1f3fb && cp <= 0x1f3ff;
const isRegionalIndicator = (cp: number): boolean => cp >= 0x1f1e6 && cp <= 0x1f1ff;
const isTag = (cp: number): boolean => cp >= 0xe0020 && cp <= 0xe007e;
// What may follow a joiner: the emoji block, the dingbats and symbols the
// standard ZWJ sequences use (a gender sign, a heart, a snowflake, the right
// arrow of "facing right"), and the black square of "black cat". Never the
// arrows or technical blocks, so symbols can't be chained into a row.
const isJoinedElement = (cp: number): boolean => cp >= 0x1f000 && cp <= 0x1faff || cp >= 0x2600 && cp <= 0x27bf || cp === 0x2b1b;
// The longest standard ZWJ sequences (a family of four, a kiss with two skin
// tones) have four elements.
const MAX_JOINED_ELEMENTS = 4;

/** Where the emoji sequence that starts at `start` ends, or `start` when none
 *  does. A sequence is a flag (two regional indicators, or a black flag with
 *  tag characters closed by the cancel tag), or elements joined by ZWJ, each a
 *  pictograph or a keycap with an optional variation selector and skin tone.
 *  Each modifier appears once and a joiner needs an element on both sides, so
 *  a run of symbols or hidden characters is never one sequence. */
function emojiSequenceEnd(cps: number[], start: number): number {
  const at = (i: number): number => (i < cps.length ? cps[i] : -1);
  let i = start;
  let elements = 1;
  if (at(i) === BLACK_FLAG && isTag(at(i + 1))) {
    let j = i + 1;
    while (isTag(at(j))) j++;
    return at(j) === TAG_CANCEL ? j + 1 : start;
  }
  if (isRegionalIndicator(at(i)) && isRegionalIndicator(at(i + 1))) return i + 2;
  for (;;) {
    const cp = at(i);
    if (isKeycapBase(cp)) {
      const next = at(i + 1) === VS16 ? i + 2 : i + 1;
      if (at(next) !== KEYCAP) return start;
      i = next + 1;
    } else if (isPictograph(cp)) {
      i++;
      if (at(i) === VS16) i++;
      if (isSkinTone(at(i))) i++;
    } else {
      return start;
    }
    if (at(i) !== ZWJ) return i;
    const afterJoiner = i + 1;
    if (!isJoinedElement(at(afterJoiner)) || elements === MAX_JOINED_ELEMENTS) return i;
    elements++;
    i = afterJoiner;
  }
}

/** Whether a string is one emoji sequence and nothing else. */
export function isProjectEmoji(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > PROJECT_ICON_EMOJI_MAX_UNITS) return false;
  const cps = Array.from(raw, (c) => c.codePointAt(0)!);
  return emojiSequenceEnd(cps, 0) === cps.length;
}

/** The first emoji sequence of what a person typed or pasted, or null when it
 *  holds none. A sequence runs on across joiners and modifiers, so a family or
 *  a flag stays whole. */
export function firstProjectEmoji(text: string): string | null {
  const cps = Array.from(text, (c) => c.codePointAt(0)!);
  for (let start = 0; start < cps.length; start++) {
    const end = emojiSequenceEnd(cps, start);
    if (end === start) continue;
    const found = String.fromCodePoint(...cps.slice(start, end));
    if (isProjectEmoji(found)) return found;
  }
  return null;
}

/** A stored icon string read back: the kind it names, or null when it is
 *  absent, unknown or malformed (the caller draws the default). */
export function parseProjectIcon(raw: unknown): ProjectIcon | null {
  if (typeof raw !== "string") return null;
  const at = raw.indexOf(":");
  if (at <= 0) return null;
  const kind = raw.slice(0, at);
  const body = raw.slice(at + 1);
  if (kind === "glyph") return isGlyphKey(body) ? { kind: "glyph", icon: body } : null;
  if (kind === "emoji") return isProjectEmoji(body) ? { kind: "emoji", emoji: body } : null;
  if (kind === "img") return STORAGE_ID.test(body) ? { kind: "image", storageId: body } : null;
  return null;
}

/** The string `projects.icon` stores for an icon. */
export function serializeProjectIcon(icon: ProjectIcon): string {
  return icon.kind === "glyph" ? `glyph:${icon.icon}` : icon.kind === "emoji" ? `emoji:${icon.emoji}` : `img:${icon.storageId}`;
}

/** What a write may carry for the icon: "" clears it, an icon string must parse
 *  and is stored in its canonical form. Anything else throws, so a typo is
 *  never stored. */
export function normalizeProjectIconInput(raw: string): string | null {
  if (raw.trim() === "") return null;
  const icon = parseProjectIcon(raw.trim());
  if (!icon) throw new Error("Pick an icon from the list, an emoji or an uploaded image");
  return serializeProjectIcon(icon);
}

/** Why an uploaded object cannot be an icon, or null when it can. */
export function projectIconImageProblem(object: { size?: number | null; contentType?: string | null } | null | undefined): string | null {
  if (!object) return "That image is gone, upload it again";
  const type = (object.contentType ?? "").toLowerCase().split(";")[0].trim();
  if (!(PROJECT_ICON_IMAGE_TYPES as readonly string[]).includes(type)) return "An icon must be a PNG, JPEG, WebP or GIF image";
  if (typeof object.size !== "number" || object.size <= 0) return "That image is empty";
  if (object.size > PROJECT_ICON_MAX_BYTES) return `An icon image must be under ${PROJECT_ICON_MAX_BYTES / 1024} KB`;
  return null;
}
