// What the "Since you looked" tile draws, as one pure decision both apps read
// (components/conversation/RecapTile on the web, the phone's session/RecapTile).
//
// ONE RULE: the row draws what it had when it mounted, or what the last press
// took. Anything newer is announced in the header line, which keeps its height,
// and a press takes it. Nothing grows or swaps under the reader without a press:
// not a note that lands, not a note written again, not the first items that wait
// on the person. The exception is the person's own to answer: once a waiting
// group is drawn its rows follow the live items (answering one takes it away).
//
// The row's own memory is `drawn` (what it drew: the note's bullets, whether a
// waiting group, whether a line at all). A row that mounts takes it from what the
// store holds then (`recapDrawnNow`), and a "reveal" press replaces it with what
// is there now (`take`). `next` is `drawn` when the waiting group left with its
// last item (so the next ones are news again); the caller stores it.
//
// Inputs: `recap` (null: not asked yet, undefined: loading), the number waiting,
// whether the tile is open (not folded), `drawn`, and `lost`: the server said the
// reader may not read the session. A lost tile is a row that mounted with no note:
// the drawn bullets and the line go, folded or open, and only what waits on the
// person stays (the table's first row). `next` carries that, so it holds when
// access comes back (a returning note is news again, announced and taken by a press).
//
//   state                                              | line  press   status   body (when open)
//   -------------------------------------------------- | ----  ------  -------  ---------------------------
//   nothing drawn at mount, nothing ready or waiting   | gone  -       -        -
//   no note yet, open                                  | yes   none    writing  -
//   no note yet, folded, row pending                   | yes   unfold  writing  -
//   no note yet, folded, not pending (nothing asked)   | yes   unfold  -        -
//   note drawn, nothing newer                          | yes   fold    -        bullets (the drawn ones)
//   note drawn, folded                                 | yes   unfold  -        -
//   waiting group drawn, items still there             | yes   fold    -        waiting (live), bullets
//   note ready, none drawn (landed, or mounted empty)  | yes   reveal  ready    -  (a press draws it, opens a folded tile)
//   a newer note while an older one is drawn           | yes   reveal  ready    the OLD bullets stay
//   first waiting items, no waiting group drawn        | yes   reveal  -        count shows; a press draws them
//   empty or failed note, no body drawn, line on page  | yes   none    empty/failed (quiet), not a button
//   empty or failed note, nothing waiting, no line     | gone
//   lost access (the reader may not read the session)  | gone (only what waits on the person stays; no note word, no unfold)
//
// "ready" is a note with bullets, including one being written again or whose
// rewrite failed (the old bullets are the best the person has). "no note yet" is
// not asked, loading or pending; it is told "writing" only while the tile is open
// or the row is really pending, so a folded tile whose note was never asked has
// no pulse and says nothing, and its header is a button that unfolds it (which
// asks). The count of what waits is always in the line. A "reveal" press never
// folds.

import type { RecapView } from "../hooks/useRecap";

type Bullets = Pick<RecapView, "status" | "bullets">;
type Bullet = RecapView["bullets"][number];

export type NoteKind = "writing" | "ready" | "empty" | "failed";
export type RecapPress = "fold" | "unfold" | "reveal";
export type RecapStatus = "writing" | "ready" | "empty" | "failed";

/** What the note is, for the tile. `recap`: null (not asked yet) and undefined (loading) both read as writing. */
export function noteKind(recap: Bullets | null | undefined): NoteKind {
  if (recap && recap.bullets.length > 0) return "ready";
  if (recap?.status === "ready") return "empty";
  if (recap?.status === "failed") return "failed";
  return "writing";
}

/** What the row has drawn: whether it drew a line at all, the note's bullets and whether a waiting group. */
export type RecapDrawn = { line: boolean; bullets: Bullet[]; waiting: boolean };

/** What the row would draw if it mounted now: the first render of an instance takes this and keeps it until a press takes more. */
export function recapDrawnNow(recap: Bullets | null | undefined, waiting: number): RecapDrawn {
  const note = noteKind(recap);
  return { line: note === "writing" || note === "ready" || waiting > 0, bullets: note === "ready" ? recap!.bullets : [], waiting: waiting > 0 };
}

export type RecapTileInput = {
  recap: Bullets | null | undefined;
  waiting: number;
  open: boolean;
  drawn: RecapDrawn;
  /** The reader lost access to the session: nothing of the note stays drawn. */
  lost?: boolean;
};

export type RecapTileView = {
  /** False: draw nothing. */
  visible: boolean;
  /** What a press on the header does; null: the header is not a button (no chevron, no aria-expanded). */
  press: RecapPress | null;
  /** The body is drawn: a button's chevron points down and it is expanded. */
  expanded: boolean;
  /** The short text beside the title. */
  status: RecapStatus | null;
  /** The body holds the waiting group. */
  waitingGroup: boolean;
  did: Bullet[];
  changed: Bullet[];
  /** The body has something to show. */
  body: boolean;
  /** Something newer than what is drawn is held for a press. */
  held: boolean;
  /** What a "reveal" press stores as `drawn`. */
  take: RecapDrawn;
  /** `drawn` as it stands now (the same object when nothing changed): the caller stores it. */
  next: RecapDrawn;
};

const sameBullets = (a: readonly Bullet[], b: readonly Bullet[]): boolean =>
  a.length === b.length && a.every((x, i) => x.message_id === b[i].message_id && x.group === b[i].group && x.text === b[i].text);

export function recapTileView(input: RecapTileInput): RecapTileView {
  const { waiting, open, lost } = input;
  // Lost access: no note, and nothing drawn from one. The emptied `drawn` is stored by the caller (a new object once, then the same one), so a note that comes back later is held for a press.
  const recap = lost ? undefined : input.recap;
  const drawn = lost && (input.drawn.line || input.drawn.bullets.length > 0) ? { line: false, bullets: [], waiting: input.drawn.waiting } : input.drawn;
  const note = noteKind(recap);
  const pending = recap?.status === "pending";
  const live = note === "ready" ? recap!.bullets : [];
  // A waiting group that lost its last item is gone: the next items are news again.
  const next = waiting === 0 && drawn.waiting ? { ...drawn, waiting: false } : drawn;
  // A press puts a line on the page for good: a row that mounted without one and then took something must not vanish when what it took goes (the item answered), only to come back.
  const take: RecapDrawn = { line: true, bullets: live.length > 0 ? live : drawn.bullets, waiting: waiting > 0 || next.waiting };
  const newNote = live.length > 0 && !sameBullets(live, drawn.bullets);
  const newWaiting = waiting > 0 && !next.waiting;
  const held = newNote || newWaiting;
  const shown = drawn.bullets;
  const visible = drawn.line || note === "ready" || waiting > 0;
  if (!visible) return { visible, press: null, expanded: false, status: null, waitingGroup: false, did: [], changed: [], body: false, held: false, take, next };
  const waitingGroup = open && next.waiting && waiting > 0;
  const hasBody = shown.length > 0 || (next.waiting && waiting > 0);
  const showBullets = open && shown.length > 0;
  const body = showBullets || waitingGroup;
  const press: RecapPress | null = held ? "reveal" : hasBody ? (open ? "fold" : "unfold") : !open && note === "writing" && !lost ? "unfold" : null;
  const status: RecapStatus | null =
    lost ? null
    : held && newNote ? "ready"
    : shown.length > 0 ? null
    : note === "writing" ? (open || pending ? "writing" : null)
    : note === "empty" || note === "failed" ? note
    : null;
  return {
    visible,
    press,
    expanded: press !== null && body,
    status,
    waitingGroup,
    did: showBullets ? shown.filter((b) => b.group === "did") : [],
    changed: showBullets ? shown.filter((b) => b.group === "changed") : [],
    body,
    held,
    take,
    next,
  };
}

/** The time a message was written: the clock for today, the day and the clock before that.
 *  `locale` undefined is the device's own. `now` comes from a hook, never read here. */
export function messageTime(at: number, locale: string | undefined, now: number): string {
  const today = new Date(now).toDateString() === new Date(at).toDateString();
  return new Intl.DateTimeFormat(locale, today ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(at);
}
