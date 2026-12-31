// How fast the pieces of a long document are drawn. A piece is cheap to build and costly to lay out, and the browser lays
// out once for a frame: pieces made one after another by timers pile up in one frame, and the frame that comes after them
// is one long task (1,000 paragraphs of 4,900 line breaks made frames of 600 ms though each piece was 60 ms). So the pieces
// of a frame are held to an amount of drawing, and the rest wait in line for the frame to be made.
// One line serves every long list on the page (the document, a table, a cell, the notes), because they share frames.

/** Units of drawing (see docPreview/layout.weightOf, which the document sizes its pieces by) a frame may be given: a few ordinary pieces, or one heavy one. */
export const FRAME_UNITS = 2_000;

type Waiter = { weight: number; run: () => void; timer?: ReturnType<typeof setTimeout> };

/** What has been given to the frame being made, those who wait for the next one in the order they came, and whether a frame is awaited. */
let spent = 0;
let line: Waiter[] = [];
let awaiting = false;

const nextFrame = (f: () => void): void => {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(f);
  else setTimeout(f, 16);
};

/** Lets through, in order, as many of those who wait as the frame has room for: the first of them always, when nothing has been given yet. */
function pump(): void {
  while (line.length) {
    const next = line[0];
    if (spent > 0 && spent + next.weight > FRAME_UNITS) break;
    line.shift();
    spent += next.weight;
    next.timer = setTimeout(next.run, 0);
  }
  if (spent > 0 && !awaiting) {
    awaiting = true;
    nextFrame(() => {
      awaiting = false;
      spent = 0;
      // Everyone who waited asks again, so no frame is given more than its units however many came.
      pump();
    });
  }
}

/**
 * Runs `run` in a turn of the event loop of its own, once there is room in a frame for a piece of `weight`. Those who wait
 * go in the order they asked, and the first in line is let through when a frame starts however heavy it is, so none
 * starves. Returns what stops it: a piece stopped while it waits leaves the line.
 */
export function paced(weight: number, run: () => void): () => void {
  const waiter: Waiter = { weight, run };
  line.push(waiter);
  pump();
  return () => {
    clearTimeout(waiter.timer);
    line = line.filter((w) => w !== waiter);
  };
}

/**
 * What is still being drawn inside the document: a list that has pieces to come says so while it does, so that what must
 * come after the body (its notes) waits for all of it and not only for the top.
 */
export type Settle = { begin(): () => void; pending(): number; subscribe(f: () => void): () => void };

export function createSettle(): Settle {
  let count = 0;
  const watchers = new Set<() => void>();
  // The watchers look after the turn's effects have all run: a list that ends and the lists inside its last piece begin in the same commit.
  const tell = () => queueMicrotask(() => watchers.forEach((f) => f()));
  return {
    begin() {
      count++;
      // Told of a beginning too: a list that drew its last piece must see the lists inside it begin, or it cannot see them end.
      tell();
      let open = true;
      return () => {
        if (!open) return;
        open = false;
        count--;
        tell();
      };
    },
    pending: () => count,
    subscribe(f) {
      watchers.add(f);
      return () => void watchers.delete(f);
    },
  };
}
