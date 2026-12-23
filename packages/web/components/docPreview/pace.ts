// How fast the pieces of a long document are drawn. A piece is cheap to build and costly to lay out, and the browser lays
// out once for a frame: pieces made one after another by timers pile up in one frame, and the frame that comes after them
// is one long task (1,000 paragraphs of 4,900 line breaks made frames of 600 ms though each piece was 60 ms). So the pieces
// of a frame are held to an amount of drawing, and a piece that would pass it waits for the frame to be made first.
// One count serves every long list on the page (the document, a table, a cell, the notes), because they share frames.

/** Units of drawing (see layout.weightOf) a frame may be given: a few ordinary pieces, or one heavy one. */
export const FRAME_UNITS = 2_000;

let spent = 0;
let resetting = false;

const nextFrame = (f: () => void): (() => void) => {
  if (typeof requestAnimationFrame === "function") {
    const id = requestAnimationFrame(f);
    return () => cancelAnimationFrame(id);
  }
  const id = setTimeout(f, 16);
  return () => clearTimeout(id);
};

/** The frame that follows takes what has been spent: the next piece starts a new account. */
function closeAccount(): void {
  if (resetting) return;
  resetting = true;
  nextFrame(() => {
    resetting = false;
    spent = 0;
  });
}

/**
 * Runs `run` in a turn of the event loop of its own, once there is room in the frame for a piece of `weight` (a piece is
 * always allowed when the frame has had nothing yet, however heavy). Returns what stops it.
 */
export function paced(weight: number, run: () => void): () => void {
  let stop: () => void = () => {};
  const start = () => {
    spent += weight;
    closeAccount();
    const timer = setTimeout(run, 0);
    stop = () => clearTimeout(timer);
  };
  if (spent === 0 || spent + weight <= FRAME_UNITS) start();
  else {
    // Wait for the frame to be made, then draw after it has been painted.
    const cancelFrame = nextFrame(() => {
      const timer = setTimeout(start, 0);
      stop = () => clearTimeout(timer);
    });
    stop = cancelFrame;
  }
  return () => stop();
}
