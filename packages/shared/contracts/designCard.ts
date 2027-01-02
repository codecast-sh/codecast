// A design card: a decision whose options are looked at. An option carries
// `shots`, its pictures, beside the page it may already have (`page_slug`),
// which is then its clickable prototype. No kind of its own: single, multi and
// rank, a run's gate, a Revise note and a passkey work on it as on any card.
//
// The server checks a shot, the CLI makes one (`cast decide --design`), and the
// web and the phone draw it, all from here.
import { closedPictureToken } from "./closedPictures";

/** One picture: a closed picture's address (contracts/closedPictures), what it shows, and a word or two to tell it from
 *  the option's others ("Phone"). Its size in pixels lets a card lay out before it loads. */
export type DesignShot = { src: string; alt: string; label?: string; width?: number; height?: number };
/** What a card's row carries of the screen as it looks today, beside its options' shots. */
export type TodayShots = { today_shots?: DesignShot[] };

export const MAX_SHOTS = 6;
export const SHOT_TEXT_MAX = 120;

export type DesignOption = { label?: string; page_slug?: string; shots?: readonly DesignShot[] };
type ShotsCard = { options: readonly DesignOption[]; today_shots?: readonly DesignShot[] | null };

/** An option given as a design. Its list of shots may be empty: then its prototype is what it looks like. */
export const isDesignOption = (o: DesignOption | undefined): boolean => !!o?.shots && (o.shots.length > 0 || !!o.page_slug);

export const isDesignCard = (d: { options?: readonly DesignOption[] } | null | undefined): boolean => !!d?.options?.some(isDesignOption);

/** The options shown as designs, by index. One is a design to ship or not; several are versions to pick from. */
export const designOptions = (d: ShotsCard): number[] => d.options.flatMap((o, i) => (isDesignOption(o) ? [i] : []));

/** An option's name on a card: its label without the asker's "(recommended)". */
export const designOptionName = (o: { label?: string } | undefined): string => (o?.label ?? "").replace(/\s*\((?:recommended|suggested)\)\s*$/i, "");

/** One picture of the full-size view. `option` is null for how it looks today; `shot` is absent where the option has
 *  only a prototype. `nth` is its place among its own version's pictures. */
export type DesignFrame = { option: number | null; nth: number; shot?: DesignShot; page?: string };

/**
 * The full-size view's pictures in the order its arrows step: the same screen of each version in turn, today's first,
 * then the next screen, so a step changes the version and leaves the eye where it was.
 */
export function designFrames(d: ShotsCard): DesignFrame[] {
  const versions: DesignFrame[][] = [
    (d.today_shots ?? []).map((shot, nth) => ({ option: null, nth, shot })),
    ...designOptions(d).map((option) => {
      const { shots = [], page_slug: page } = d.options[option]!;
      return shots.length ? shots.map((shot, nth) => ({ option, nth, shot, ...(page ? { page } : {}) })) : [{ option, nth: 0, page }];
    }),
  ];
  const deepest = Math.max(0, ...versions.map((v) => v.length));
  return Array.from({ length: deepest }, (_, nth) => versions.flatMap((v) => v[nth] ?? [])).flat();
}

/** The pictures of a card that is folded: each version by its name, or each screen of one design by its own. */
export function designTiles(d: ShotsCard): (DesignFrame & { option: number; name: string })[] {
  const several = designOptions(d).length > 1;
  return designFrames(d).flatMap((f) => (f.option === null || (several && f.nth > 0) ? [] : [{ ...f, option: f.option, name: (!several && f.shot?.label) || designOptionName(d.options[f.option]!) }]));
}

/**
 * What one screen's frame on the card holds. New: the option's picture, or its prototype where it has none. Today: the
 * same screen as it looks now, or nothing where there is none (`absent`), so what is proposed never shows under Today.
 * `size` gives the frame its shape on both sides, so the flip happens in place.
 */
export function designScreen(d: ShotsCard, option: number, nth: number, today: boolean): { shot?: DesignShot; page?: string; absent: boolean; size?: DesignShot } {
  const { shots, page_slug: page } = d.options[option]!;
  const now = shots?.[nth], before = d.today_shots?.[nth];
  return { shot: today ? before : now, page: today ? undefined : page, absent: today && !before, size: now ?? before };
}

/** Whether a picture is a phone's screen: taller than it is wide. Unknown sizes read as wide. */
export const isTallShot = (s: DesignShot | undefined): boolean => !!s?.width && !!s.height && s.height > s.width * 1.2;

/** The closed pictures a card shows, by token. */
export const cardShotTokens = (d: { options?: readonly DesignOption[]; today_shots?: readonly DesignShot[] | null }, origin?: string | null): string[] => [
  ...new Set([...(d.today_shots ?? []), ...(d.options ?? []).flatMap((o) => o.shots ?? [])].map((s) => closedPictureToken(s.src, origin)).filter((t): t is string => !!t)),
];

/** Why these pictures cannot go on a card, or null. Whether each exists and is the asker's own is the server's to check. */
export function invalidShots(d: ShotsCard, origin?: string | null): string | null {
  const lists: Array<[string, readonly DesignShot[] | null | undefined, string | undefined]> = [
    ["How it looks today", d.today_shots, undefined],
    ...d.options.map((o, i): [string, readonly DesignShot[] | undefined, string | undefined] => [`Option ${i + 1}`, o.shots, o.page_slug]),
  ];
  for (const [whose, shots, page] of lists) {
    if (!shots) continue;
    if (!shots.length && !page && whose !== "How it looks today") return `${whose}: a design needs a picture or a prototype`;
    if (shots.length > MAX_SHOTS) return `${whose}: at most ${MAX_SHOTS} pictures`;
    for (const s of shots) {
      if (!closedPictureToken(s.src, origin)) return `${whose}: a picture is given by the address \`cast image --closed\` prints, or as a file to \`cast decide --design\``;
      if (!s.alt.trim()) return `${whose}: every picture needs words for what it shows`;
      if (s.alt.length > SHOT_TEXT_MAX || (s.label?.length ?? 0) > SHOT_TEXT_MAX) return `${whose}: a picture's words are at most ${SHOT_TEXT_MAX} characters`;
    }
  }
  if (d.today_shots?.length && !d.options.some(isDesignOption)) return "How it looks today is shown beside a design: give at least one option its own (--design 1=new.png)";
  return null;
}
