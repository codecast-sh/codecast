// A repo's icon: what the daemon guessed from the checkout, and what the person
// chose instead. One row per user and repo (the key `normalizeGitRemote` makes).
//
// The person's choice is one string:
//   guess            draw the daemon's guess (the default; the letter tile when there is none)
//   letter           draw the plain letter tile, whatever was guessed
//   <icon string>    a pick, encoded exactly like `projects.icon` (glyph:, emoji:, img:)
//
// A guess never overwrites a pick or `letter`. The guess itself is a small PNG
// the daemon made: never SVG, never anything the daemon did not decode and
// re-encode. The server keeps it as a Convex storage object and a row carries
// only its storage id (`guess_image`), so a list push never holds the bytes and
// clients draw it as they draw a project's uploaded icon. PURE isomorphic data:
// daemon, server and both clients import it.

import { parseProjectIcon, serializeProjectIcon, type ProjectIcon } from "./projectIcon";

/** The edge, in pixels, of a guessed icon. */
export const REPO_ICON_SIZE = 64;
/** The most bytes a guessed PNG may weigh. */
export const REPO_ICON_PNG_MAX_BYTES = 16 * 1024;
/** The base64 form of the largest PNG, which is what a row stores. */
export const REPO_ICON_B64_MAX = Math.ceil(REPO_ICON_PNG_MAX_BYTES / 3) * 4;

export type RepoIconChoice = "guess" | "letter" | (string & {});

/** What a tile draws for a repo. */
export type RepoIconView =
  | { kind: "letter" }
  /** The daemon's guessed PNG, a Convex storage object. */
  | { kind: "guess"; storageId: string }
  | { kind: "pick"; icon: ProjectIcon };

export interface RepoIconRowFacts {
  choice?: string | null;
  /** Storage id of the guessed PNG, on the wire while the guess is what is drawn. */
  guess_image?: string | null;
}

/** A choice a write may carry, in its canonical form; throws on anything else so a typo is never stored. */
export function normalizeRepoIconChoice(raw: string): RepoIconChoice {
  const text = raw.trim();
  if (text === "guess" || text === "letter") return text;
  const icon = parseProjectIcon(text);
  if (!icon) throw new Error("Pick an icon from the list, an emoji, an uploaded image, the letter tile or the guess");
  return serializeProjectIcon(icon);
}

/** What a row says to draw. A pick that no longer parses falls back to the guess, and no guess is the letter tile. */
export function repoIconView(row: RepoIconRowFacts | null | undefined): RepoIconView {
  const choice = row?.choice ?? "guess";
  if (choice === "letter") return { kind: "letter" };
  if (choice !== "guess") {
    const icon = parseProjectIcon(choice);
    if (icon) return { kind: "pick", icon };
  }
  return row?.guess_image ? { kind: "guess", storageId: row.guess_image } : { kind: "letter" };
}

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const PNG_IEND = "\0\0\0\0IEND\xae\x42\x60\x82";
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Why a base64 string cannot be a guessed icon, or null when it can: a PNG of
 *  the guess size, under the cap. The server calls it on what a daemon sends,
 *  before it stores the bytes. */
export function repoIconPngProblem(b64: unknown): string | null {
  if (typeof b64 !== "string" || b64.length === 0) return "A repo icon needs an image";
  if (b64.length > REPO_ICON_B64_MAX) return `A repo icon must be under ${REPO_ICON_PNG_MAX_BYTES / 1024} KB`;
  if (b64.length % 4 !== 0 || !B64.test(b64)) return "A repo icon must be base64";
  // The first 33 bytes hold the signature and the IHDR chunk: 24 base64 characters give 18, 44 give 33.
  const head = atob(b64.slice(0, 44));
  const byte = (i: number): number => head.charCodeAt(i);
  if (head.length < 33 || PNG_SIGNATURE.some((b, i) => byte(i) !== b)) return "A repo icon must be a PNG";
  if (head.slice(12, 16) !== "IHDR") return "A repo icon must be a PNG";
  const dim = (at: number): number => ((byte(at) << 24) | (byte(at + 1) << 16) | (byte(at + 2) << 8) | byte(at + 3)) >>> 0;
  if (dim(16) < 1 || dim(16) > REPO_ICON_SIZE || dim(20) < 1 || dim(20) > REPO_ICON_SIZE) return `A repo icon is at most ${REPO_ICON_SIZE} by ${REPO_ICON_SIZE} pixels`;
  // The last 12 bytes are the empty IEND chunk: length, type and its fixed CRC. Anything after it
  // (bytes smuggled in under the cap) or a file cut short makes the tail something else.
  if (!atob(b64).endsWith(PNG_IEND)) return "A repo icon must be a PNG";
  return null;
}
