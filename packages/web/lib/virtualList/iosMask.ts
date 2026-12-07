// Show iOS's pending scroll corrections instead of letting the content drift.
//
// On iOS Safari a scrollTop write during a touch or momentum stops the scroll
// dead, so virtual-core holds every correction (a row above the view measured
// taller than its estimate, an older page prepended) in _iosDeferredAdjustment
// and writes it once the scroll settles. Until then nothing compensates: the
// content drifts by the pending amount under the reader and snaps back when
// momentum ends (measured in the momentum rig: about 20 shifts and one 3,000
// to 5,000 px jump per upward fling).
//
// The mask translates the rows' parent up by the pending amount, so the
// content stays where the reader had it. A transform also counts toward the
// scroller's scrollable overflow, so the scroll range shrinks by the same
// amount and the bottom never shows a blank strip. The range the virtualizer
// renders follows the offset the reader sees (real scrollTop plus pending).
// The translate is removed in the same task as the library's settle write,
// so that write moves nothing on screen. This is react-virtuoso's iOS
// "deviation". Off iOS the pending amount is always 0 and this does nothing.

type Internals = {
  _iosDeferredAdjustment?: number;
  _flushIosDeferredIfReady?: () => void;
  _iosTouching?: boolean;
  _iosJustTouchEnded?: boolean;
  scrollOffset: number | null;
  isScrolling: boolean;
  calculateRange: () => unknown;
  __iosMaskSync?: () => void;
};

// virtual-core's own check, which it does not export.
let ios: boolean | undefined;
function isIOSWebKit(): boolean {
  if (ios !== undefined) return ios;
  if (typeof navigator === "undefined") return (ios = false);
  if (/iP(hone|od|ad)/.test(navigator.userAgent)) return (ios = true);
  return (ios = navigator.platform === "MacIntel" && (navigator.maxTouchPoints ?? 0) > 0);
}

/**
 * A scroll correction made outside the virtualizer (the transcript's
 * older-page pin). On iOS during a touch or momentum, where a scrollTop write
 * would stop the fling, it joins the held amount and the mask shows it.
 * Returns false when the caller should write scrollTop itself.
 */
export function holdIosCorrection(virtualizer: unknown, delta: number): boolean {
  const v = virtualizer as Internals & { maybeNotify?: () => void };
  if (!v.__iosMaskSync || !isIOSWebKit() || !(v.isScrolling || v._iosTouching || v._iosJustTouchEnded)) return false;
  v._iosDeferredAdjustment = (v._iosDeferredAdjustment ?? 0) + delta;
  v.__iosMaskSync();
  // The range follows the offset the reader sees, which just moved.
  v.maybeNotify?.();
  return true;
}

/** The element whose children are the rows, inside a scroller. */
export function rowsParent(scroller: HTMLElement | null): HTMLElement | null {
  return scroller?.querySelector<HTMLElement>("[data-vkey]")?.parentElement ?? null;
}

/**
 * Install the mask on a virtualizer. `getEl` returns the element whose
 * children are the rows. Returns `sync`, which paints the current pending
 * amount: call it where row positions reach the DOM (a layout effect after
 * each commit; onChange too when the virtualizer writes positions directly).
 */
export function maskIosCorrections(virtualizer: unknown, getEl: () => HTMLElement | null): () => void {
  const v = virtualizer as Internals;
  if (v.__iosMaskSync) return v.__iosMaskSync;
  const pending = () => v._iosDeferredAdjustment ?? 0;

  let shown = 0;
  let painted: HTMLElement | null = null;
  const paint = (d: number) => {
    if (d === 0 && shown === 0) return;
    const el = getEl();
    if (painted && painted !== el) painted.style.transform = "";
    painted = el;
    if (!el) { shown = 0; return; }
    el.style.transform = d ? `translateY(${-d}px)` : "";
    shown = d;
  };
  const sync = () => paint(pending());

  const range = v.calculateRange;
  v.calculateRange = () => {
    const d = pending();
    const real = v.scrollOffset;
    if (!d || real == null) return range();
    v.scrollOffset = real + d;
    try { return range(); } finally { v.scrollOffset = real; }
  };

  const flush = v._flushIosDeferredIfReady;
  if (flush) {
    v._flushIosDeferredIfReady = () => {
      if (!pending() || v.isScrolling || v._iosTouching || v._iosJustTouchEnded) return flush();
      // Unmask first: while masked the scroll range is shorter by the pending
      // amount, and the settle write would be clamped to it.
      paint(0);
      flush();
      // The library skips the write during a rubber-band bounce; keep showing it.
      if (pending()) paint(pending());
    };
  }

  v.__iosMaskSync = sync;
  return sync;
}
