// Run a layout read where the browser has laid the page out already and has
// not yet painted it.
//
// A read of geometry (scrollHeight, getBoundingClientRect, offsetWidth, a
// scroll write) right after the DOM changed makes the browser lay the page out
// inside script, then again for every write that follows. A conversation
// switch did that three times in its own frame, against a transcript it had
// just rebuilt (ct-112330: 80-200 ms of forced layout, a 0.4-0.7 s frame).
//
// A ResizeObserver delivers after the frame's layout and before its paint, so
// a read there finds the page laid out, and a write there still paints in the
// same frame. Each pass re-observes the root element: a fresh observation is
// always delivered once, and the root is the shallowest element there is, so
// whatever a job resizes deeper down is delivered again in the same frame
// instead of raising a ResizeObserver loop error.
//
// Work that runs after layout already (inside a pass, or a commit made from a
// resize callback: `whileLaidOut`) cannot wait for this frame's pass, which
// has gone by: a job queued there runs as soon as that work returns, still
// before paint.

type Job = () => void;

let queue: Job[] = [];
let depth = 0;
let observer: ResizeObserver | null = null;

function drain() {
  (globalThis as any).__alDrains = ((globalThis as any).__alDrains ?? 0) + 1;
  depth++;
  try {
    // A job may queue another (a clamp mounts a row that measures itself).
    let rounds = 0;
    while (queue.length) {
      if (++rounds % 200 === 0) { console.error('DRAIN LOOP', rounds, queue.length, queue.map((j) => String(j).slice(0, 200)).join(' ### ')); if (rounds > 1000) throw new Error('loop'); }
      const due = queue;
      queue = [];
      for (const job of due) {
        try { job(); } catch (err) { queueMicrotask(() => { throw err; }); }
      }
    }
  } finally {
    depth--;
  }
}

/** Run `job` once the browser has laid the page out, before it paints. */
export function afterLayout(job: Job): void {
  if (queue.length > 50 && queue.length % 50 === 1) console.error('AL QUEUE', queue.length, depth, (globalThis as any).__alArms, (globalThis as any).__alDrains, new Error().stack?.split('\n').slice(2,5).join(' | '));
  queue.push(job);
  if (depth > 0 || queue.length > 1) return;
  // No layout to wait for (a test's DOM without a ResizeObserver).
  if (typeof ResizeObserver === "undefined" || typeof document === "undefined") {
    queueMicrotask(drain);
    return;
  }
  const root = document.documentElement;
  (globalThis as any).__alArms = ((globalThis as any).__alArms ?? 0) + 1;
  if ((globalThis as any).__alArms % 2000 === 0) console.error('ARMS', (globalThis as any).__alArms, String(job).slice(0, 300), new Error().stack?.split('\n').slice(2,9).join(' | '));
  observer ??= new ResizeObserver(drain);
  observer.unobserve(root);
  observer.observe(root);
}

/** Run `work` that runs after layout already (a resize callback's commit):
 *  jobs it queues run as soon as it returns. */
export function whileLaidOut(work: () => void): void {
  depth++;
  try {
    work();
  } finally {
    depth--;
  }
  if (depth === 0 && queue.length) drain();
}
