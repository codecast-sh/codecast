// Stands in for the sanitizers in the charts bundle: a live canvas already runs
// code, and what contains it is its frame (shared/render/liveCanvas.ts).
export const isSafeCanvasLink = (href: unknown): href is string => typeof href === "string";
export const sanitizeCanvasElement = (): void => {};
export const sanitizeCanvasCss = (css: string): string => css;
export const isTrustedAbsoluteImageSrc = (): boolean => true;
