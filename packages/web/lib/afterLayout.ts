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
// same frame. A write there still dirties the layout for the next read, so a
// job reads and hands back what it will write: a pass runs every job's reads
// first, then every write, and the page is laid out once for all of them.
// Each pass re-observes the root element: a fresh observation is
// always delivered once, and the root is the shallowest element there is, so
// whatever a job resizes deeper down is delivered again in the same frame
// instead of raising a ResizeObserver loop error.
//
// Work that runs after layout already cannot wait for this frame's pass,
// which has gone by, and re-observing the root then would only raise a
// ResizeObserver loop error and wait a frame. A job queued inside a pass runs
// in that pass; one queued by a microtask the pass left behind runs in a
// microtask; one queued by a commit made from a resize callback
// (`whileLaidOut`) runs as soon as that commit returns. All of them still run
// before paint.

/** Reads layout, and returns what it will write (a scroll, a style, a
 *  flushSync'd state), if anything: that runs once every job has read. */
type Job = () => void | (() => void);

let queue: Job[] = [];
let depth = 0;
let observer: ResizeObserver | null = null;
let armedWith: typeof ResizeObserver | undefined;

// Set by a pass for the microtasks its jobs queued (a MutationObserver
// callback for what they wrote): those run right after it, before paint.
let justDrained = false;

function guarded(fn: Job): ReturnType<Job> {
  try { return fn(); } catch (err) { queueMicrotask(() => { throw err; }); }
}

function drain() {
  justDrained = true;
  depth++;
  try {
    // A job may queue another (a clamp mounts a row that measures itself).
    while (queue.length) {
      const due = queue;
      queue = [];
      const writes: (() => void)[] = [];
      for (const job of due) {
        const write = guarded(job);
        if (typeof write === "function") writes.push(write);
      }
      for (const write of writes) guarded(write);
    }
  } finally {
    depth--;
    queueMicrotask(() => { justDrained = false; });
  }
}

/** Run `job` once the browser has laid the page out, before it paints. A job
 *  that writes returns the write instead of making it, so no other job's read
 *  comes after it. */
export function afterLayout(job: Job): void {
  queue.push(job);
  // Armed already, unless the window it was armed in has been replaced (a
  // test's DOM): that one will never deliver.
  if (depth > 0 || (queue.length > 1 && armedWith === globalThis.ResizeObserver)) return;
  // No layout to wait for (a test's DOM without a ResizeObserver), or this
  // frame's pass has run already.
  if (justDrained || typeof ResizeObserver === "undefined" || typeof document === "undefined") {
    queueMicrotask(drain);
    return;
  }
  if (!observer || armedWith !== ResizeObserver) {
    observer = new ResizeObserver(drain);
    armedWith = ResizeObserver;
  }
  const root = document.documentElement;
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
  if (depth > 0) return;
  if (queue.length) drain();
  else {
    // Nothing to read yet, but what it wrote may still ask from a microtask
    // (a MutationObserver callback): that runs before this clears.
    justDrained = true;
    queueMicrotask(() => { justDrained = false; });
  }
}
