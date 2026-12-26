// Pictures of a page published in codecast, drawn on the server (`cast publish shot`).
//
// 1. The CLI makes a random pass and asks Convex to accept its hash for one
//    page, that page's version now, and the caller (convex/pageShots.ts).
// 2. It posts the pass and the widths to the drawing worker
//    (infra/replay-player), which never takes an address.
// 3. The worker presents the pass to Convex before a browser starts. Convex
//    checks access again, takes the time from the day's budget and answers
//    with the page to draw. The worker reports the seconds it used.
//
// Nothing is stored: the pictures are the answer to the worker's request.

export const PAGE_SHOT_URL = "https://replay.codecast.sh/page";
export const PAGE_SHOT_PATH = "/page";
/** The CLI asks for a pass here. */
export const PAGE_SHOT_PASS_PATH = "/cli/page-shots/pass";
/** The worker presents a pass (`admit`) and reports what it used (`settle`) here. */
export const PAGE_SHOT_WORKER_PATH = "/cli/page-shots/worker";

/** A phone, and a laptop's window. */
export const PAGE_SHOT_WIDTHS = [390, 1280] as const;

export const PAGE_SHOT_LIMITS = {
  /** A pass opens nothing after this long. */
  pass_ttl_ms: 60_000,
  max_widths: 3,
  min_width: 320,
  max_width: 1920,
  /** Longest part of a page drawn, in CSS pixels; the answer says when a page is longer. */
  max_height: 20_000,
  /** The worker closes its browser after this long whatever it has drawn. */
  draw_ms: 45_000,
  /**
   * Browser seconds held for a request until the worker reports what it used:
   * the drawing, and the minute after which Cloudflare ends a browser nobody
   * closed, with a little for closing. A drawing cut off keeps it all.
   */
  reserved_s: 110,
  /** Browser seconds in any 24 hours, over everyone: 2 hours. With Cloudflare's price of $0.09 an hour, at most $5.40 in 30 days. */
  day_s: 7_200,
  /** One person's part of it. Every card's readers run on the asker's account: up to 600 readings a day on one (Dec 2026). */
  person_day_s: 6_000,
  /** Requests drawing at the same time. */
  at_once: 5,
} as const;

/** One picture: a strip of the page, top to bottom, no taller than a reader sees at full size. */
export interface PageShotStrip {
  width: number;
  /** Where it starts on the page, and how tall it is, in CSS pixels. */
  y: number;
  height: number;
  jpeg_base64: string;
}

export interface PageShotResult {
  version: number;
  seconds: number;
  pages: Array<{ width: number; height: number; cut: boolean; strips: PageShotStrip[] }>;
  /** What the page asked for and did not get, so a picture that looks emptier says why. */
  left_out: { writes: number; addresses: number; frames: number };
}

export interface PageShotRequest {
  pass: string;
  widths: number[];
  /** The password's key (/cli/artifacts/unlock), for a page behind one. */
  k?: string;
}

export type PageShotRefusal = "not_found" | "password" | "email" | "expired" | "changed" | "pass" | "busy" | "budget";

/** The refusals in words, for whoever ran the command. */
export const PAGE_SHOT_REFUSALS: Record<PageShotRefusal, string> = {
  not_found: "There is no such page, or you may not open it.",
  password: "This page has a password. Pass it on stdin with --password-stdin.",
  email: "This page asks each viewer for an email first, so only its owner can take its picture.",
  expired: "This page has expired.",
  changed: "The page was published again just now. Run the command again.",
  pass: "The request took too long to start. Run the command again.",
  busy: "Too many pictures are being drawn. Run the command again in a minute.",
  budget: "Today's time for drawing pages is used up.",
};

/** The widths of a request, checked, or why they are refused. */
export function pageShotWidths(raw: unknown): number[] | string {
  const { max_widths, min_width, max_width } = PAGE_SHOT_LIMITS;
  if (!Array.isArray(raw) || !raw.length || raw.length > max_widths) return `give one to ${max_widths} widths`;
  if (!raw.every((w) => Number.isInteger(w) && w >= min_width && w <= max_width)) return `a width is a whole number from ${min_width} to ${max_width}`;
  return [...new Set(raw as number[])];
}
