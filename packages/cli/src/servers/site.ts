/** The HTTP-actions address of a Convex deployment: the same host with `.cloud` read as `.site`, as every CLI call derives it. */
export function siteUrlOf(convexUrl: string): string {
  return convexUrl.replace(".cloud", ".site");
}
