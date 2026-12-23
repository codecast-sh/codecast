/**
 * The size asked for is the size the page gets, whatever the site's zoom.
 *
 * The engine sets a viewport in unzoomed pixels, and Chrome then divides by the
 * zoom the person keeps for that site: at 125%, 1440x900 lays the page out at
 * 1152x720, so a layout check looks at the wrong breakpoint. The site's zoom is
 * theirs to keep, so the size sent to the engine is scaled up by it, and the
 * pixel density down, which leaves the page at the asked size at 1x.
 */

export interface PageSize {
  width: number;
  height: number;
}

export interface ViewportEngine {
  /** Set the engine's viewport; an error message when it could not. */
  set(width: number, height: number, scale?: number): string | null;
  /** `[innerWidth, devicePixelRatio]` of the page, or null when unreadable. */
  read(): [number, number] | null;
}

/** What to ask the engine for so a page at `zoom` lays out at `size`. */
export function zoomedViewport(size: PageSize, zoom: number): PageSize & { scale: number } {
  // Chrome rounds the divided size to the nearest pixel, so rounding here gives
  // back exactly the asked size at any zoom of 100% or more.
  const px = (n: number) => Math.round(n * zoom);
  return { width: px(size.width), height: px(size.height), scale: 1 / zoom };
}

/** Lay the page out at `size`; an error message when the engine refused. */
export function fitViewport(size: PageSize, engine: ViewportEngine): string | null {
  // At a density of 1 the pixel ratio the page reports is its zoom.
  const failed = engine.set(size.width, size.height);
  if (failed) return failed;
  const zoom = engine.read()?.[1];
  if (!zoom || !Number.isFinite(zoom) || Math.abs(zoom - 1) < 0.01) return null;
  const to = zoomedViewport(size, zoom);
  return engine.set(to.width, to.height, to.scale);
}

/**
 * After a navigation: true when the page still carries the viewport `size` was
 * fitted to, and the site it is on now has another zoom. Width times pixel
 * ratio is the asked width under any zoom while the viewport is in place, so a
 * tab that never had it (a fresh one, at its window's size) is left alone.
 */
export function needsRefit(size: PageSize, page: [number, number] | null): boolean {
  if (!page) return false;
  const [innerWidth, ratio] = page;
  return Math.abs(innerWidth * ratio - size.width) <= 1 + ratio && Math.abs(innerWidth - size.width) > 1;
}
