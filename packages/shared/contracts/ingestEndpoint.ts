// Where a keyed source posts: the door under a Convex origin. A leaf module
// with no imports, so the web analytics boot path and the Ops page's snippet
// builders share one definition without the Ops model's imports coming along.

/** The ingest door under a Convex HTTP-actions origin. */
export function ingestEndpoint(convexUrl: string): string {
  return `${convexUrl.replace(/\/+$/, "")}/cli/ingest`;
}
