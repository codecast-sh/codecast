// Where the end of a virtualized list is, without asking the DOM.
//
// virtual-core answers "is the reader at the end" and "where is the end" from
// scrollHeight - clientHeight, read on demand. It asks during render (a count
// change under anchorTo:'end': was the reader at the end before the append?)
// and in the commit's layout effect (followOnAppend's scrollToEnd). Sending a
// prompt runs both inside the Enter key's own task, against a page the send
// has just changed (the box emptied, the prompt appended), so each read laid
// out the whole transcript before the key could return (ct-104404).
//
// The rows' height is the virtualizer's own model (getTotalSize). The rest of
// the scroller (what sits outside the rows' spacer, and its own height) comes
// from ResizeObserver entries on the scroller, its content and the spacer,
// which the browser delivers after a layout it has already done: no read of
// ours, and content and spacer always from the same layout. Until the first
// entries arrive, the library's own read stands.

// getMaxScrollOffset is private in virtual-core's types, and is the one place
// isAtEnd, getOffsetForIndex and getOffsetForAlignment ask the DOM for the end.
type EndVirtualizer = { getTotalSize: () => number };
type WithEnd = EndVirtualizer & { getMaxScrollOffset: () => number; __libMaxScrollOffset?: () => number };

const blockSize = (entry: ResizeObserverEntry): number =>
  entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;

/** The rows' spacer inside a scroller's content: the element marked data-vlist-rows. */
const spacerIn = (content: Element | null) => content?.querySelector("[data-vlist-rows]") ?? null;

export function createEndFromModel() {
  let observed: [scroller: Element, content: Element, spacer: Element] | null = null;
  let observer: ResizeObserver | null = null;
  let viewport: number | null = null;
  let contentHeight: number | null = null;
  let spacerHeight: number | null = null;

  const forget = () => {
    observer?.disconnect();
    observer = null;
    observed = null;
    viewport = contentHeight = spacerHeight = null;
  };

  return {
    /**
     * Point the virtualizer's end at the model. Call on every render; the
     * library's own read is kept for the time before the first entries.
     */
    apply(virtualizer: EndVirtualizer) {
      const v = virtualizer as WithEnd;
      const lib = (v.__libMaxScrollOffset ??= v.getMaxScrollOffset);
      v.getMaxScrollOffset = () => {
        if (!viewport || contentHeight === null || spacerHeight === null) return lib();
        return Math.max(0, virtualizer.getTotalSize() + contentHeight - spacerHeight - viewport);
      };
    },

    /** Observe the scroller, its content and the rows' spacer. Call after each commit. */
    attach(scroller: HTMLElement | null) {
      const content = scroller?.firstElementChild ?? null;
      const spacer = spacerIn(content);
      if (observed && observed[0] === scroller && observed[1] === content && observed[2] === spacer) return;
      forget();
      if (!scroller || !content || !spacer || typeof ResizeObserver === "undefined") return;
      observed = [scroller, content, spacer];
      observer = new ResizeObserver((entries) => {
        for (const entry of entries) {
          if (entry.target === scroller) viewport = entry.contentRect.height;
          else if (entry.target === content) contentHeight = blockSize(entry);
          else if (entry.target === spacer) spacerHeight = blockSize(entry);
        }
      });
      for (const el of observed) observer.observe(el);
    },

    detach: forget,
  };
}

export type EndFromModel = ReturnType<typeof createEndFromModel>;
