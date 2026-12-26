// Which tables overflow their frame, found with one observer for the whole page: a table that scrolls sideways is a
// region a keyboard can reach, and one that does not is not a stop on the way.

export type OverflowWatch = {
  /** Calls `report` now and whenever the frame or the table in it changes size; returns the way to stop. */
  watch(frame: HTMLElement, report: (overflows: boolean) => void): () => void;
  disconnect(): void;
};

export function createOverflowWatch(): OverflowWatch {
  const reports = new Map<Element, { frame: HTMLElement; report: (overflows: boolean) => void }>();
  let observer: ResizeObserver | null | undefined;
  const check = (el: Element) => {
    const entry = reports.get(el);
    if (entry) entry.report(entry.frame.scrollWidth > entry.frame.clientWidth + 1);
  };
  return {
    watch(frame, report) {
      const table = frame.firstElementChild;
      reports.set(frame, { frame, report });
      if (table) reports.set(table, { frame, report });
      if (observer === undefined) observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver((entries) => entries.forEach((e) => check(e.target)));
      observer?.observe(frame);
      if (table) observer?.observe(table);
      check(frame);
      return () => {
        observer?.unobserve(frame);
        reports.delete(frame);
        if (table) {
          observer?.unobserve(table);
          reports.delete(table);
        }
      };
    },
    disconnect() {
      observer?.disconnect();
      reports.clear();
    },
  };
}
