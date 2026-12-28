import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { adoptFrame, claimFrame, frameAttributes, frameLoaded, hasParkedFrame, makePageFrame, placeFrame, releaseFrame, type FrameContent, type PageHeight } from "../lib/pageFramePool";

/** The page's iframe. A frame for the same page parked a moment ago (lib/pageFramePool) is moved in still loaded;
 *  otherwise the embed renders its own, which the pool adopts, and either way the frame is parked on unmount for the
 *  next embed of that page. Keyed by its content by its parent: new content is a new frame. */
export function PooledFrame({ content, poolKey, title, frameRef, onLoad, onHeight }: {
  /** Read at mount. */
  content: FrameContent;
  /** The page version this address shows (frameKey), null while unconfirmed: what the pool keeps the frame under. */
  poolKey: string | null;
  title: string;
  frameRef: RefObject<HTMLIFrameElement | null>;
  onLoad: () => void;
  onHeight: (h: PageHeight) => void;
}) {
  const slotRef = useRef<HTMLSpanElement>(null);
  const ownRef = useRef<HTMLIFrameElement>(null);
  const keyRef = useRef(poolKey);
  keyRef.current = poolKey;
  const loadRef = useRef(onLoad);
  loadRef.current = onLoad;
  // Decided once, at mount: render a frame of our own unless one waits parked.
  const [parkedAtMount] = useState(() => hasParkedFrame(poolKey));
  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!slot) return;
    const claimed = claimFrame(keyRef.current);
    // A frame was parked at render but another embed of the same page took it first: this one builds its own.
    const built = !claimed && !ownRef.current ? makePageFrame(content) : null;
    const frame = claimed?.frame ?? ownRef.current ?? built;
    if (!frame) return;
    if (built) {
      slot.appendChild(built);
      adoptFrame(built, false);
    } else if (claimed) {
      // Parked within this same commit (the embed remounted): the parked frame is further along than the one this
      // render started, so that one stops and leaves. React only removes the slot around it, never the frame itself.
      const own = ownRef.current;
      if (own && own !== frame) {
        own.src = "about:blank";
        own.remove();
      }
      placeFrame(frame, slot);
    } else adoptFrame(frame);
    frame.title = title;
    (frameRef as { current: HTMLIFrameElement | null }).current = frame;
    const onFrameLoad = () => { frameLoaded(frame); loadRef.current(); };
    frame.addEventListener("load", onFrameLoad);
    if (claimed?.height) onHeight(claimed.height);
    if (claimed?.loaded) loadRef.current();
    return () => {
      frame.removeEventListener("load", onFrameLoad);
      if (frameRef.current === frame) (frameRef as { current: HTMLIFrameElement | null }).current = null;
      releaseFrame(frame, keyRef.current);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <span ref={slotRef} className="block h-full w-full">
      {!parkedAtMount && (
        <iframe ref={ownRef} {...content} {...frameAttributes(content)} title={title} />
      )}
    </span>
  );
}
