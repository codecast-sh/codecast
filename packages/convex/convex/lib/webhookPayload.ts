// A Convex document holds at most 1 MiB, and a GitHub delivery can be bigger
// (a push touching thousands of files, a PR with a huge body). Storing such a
// payload as-is threw, so the delivery was lost whole: ~24 a day on
// 2026-11-12. fitWebhookPayload shortens the biggest lists and strings until
// the JSON fits, which keeps every identifying field (repository, refs, shas,
// numbers) a processor routes on. Of a push it keeps every commit: one left
// out is a hole in main. Pure, loads without the Convex runtime.

export const WEBHOOK_PAYLOAD_MAX_BYTES = 900_000;

const bytes = (s: string) => new TextEncoder().encode(s).length;

function shrink(value: unknown, maxString: number, maxItems: number): unknown {
  if (typeof value === "string") return value.length > maxString ? value.slice(0, maxString) : value;
  if (Array.isArray(value)) return value.slice(0, maxItems).map((v) => shrink(v, maxString, maxItems));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shrink(v, maxString, maxItems)]));
  }
  return value;
}

/** A message by its start and its end: the subject, and the trailers that say whose work it is. */
const shortMessage = (message: unknown, max: number) =>
  typeof message === "string" && message.length > max ? `${message.slice(0, max / 2)}\n\n${message.slice(-max / 2)}` : message;

/**
 * A pushed commit by what its processor reads, its message cut to `maxMessage`. With more than `maxFiles` files it
 * lists none, which reads as files unknown (a commit that may touch any deploy target), never as fewer than it has.
 */
function shortCommit(c: any, maxMessage: number, maxFiles: number): unknown {
  const files = [c?.added, c?.modified, c?.removed].reduce((n, l) => n + (Array.isArray(l) ? l.length : 0), 0);
  return {
    id: c?.id, distinct: c?.distinct, timestamp: c?.timestamp, message: shortMessage(c?.message, maxMessage),
    author: { name: shrink(c?.author?.name, 100, 0), email: shrink(c?.author?.email, 100, 0), username: shrink(c?.author?.username, 100, 0) },
    ...(files <= maxFiles ? { added: c?.added, modified: c?.modified, removed: c?.removed } : {}),
  };
}

/** The payload unchanged when it fits; otherwise the same JSON with long strings and lists cut until it does. */
export function fitWebhookPayload(payload: string, maxBytes = WEBHOOK_PAYLOAD_MAX_BYTES): string {
  if (bytes(payload) <= maxBytes) return payload;
  let parsed: any;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return "{}";
  }
  // One commit too big by itself is cut like anything else, which keeps some of its files.
  if (Array.isArray(parsed?.commits) && parsed.commits.length > 1) {
    const { commits, ...rest } = parsed;
    for (const [message, files] of [[8192, 200], [2048, 200], [2048, 40], [1024, 10], [400, 0], [160, 0]] as const) {
      const fitted = JSON.stringify({ ...(shrink(rest, 1024, 20) as object), commits: commits.map((c: unknown) => shortCommit(c, message, files)) });
      if (bytes(fitted) <= maxBytes) return fitted;
    }
  }
  for (let maxString = 8192, maxItems = 500; maxString >= 64; maxString >>= 1, maxItems >>= 1) {
    const fitted = JSON.stringify(shrink(parsed, maxString, Math.max(maxItems, 1)));
    if (bytes(fitted) <= maxBytes) return fitted;
  }
  return "{}";
}

/** The files a push payload's commit names (added, modified, removed), in
 *  the commits table's file shape, capped so a sweeping commit stays a row. */
export const PUSH_FILES_CAP = 200;
export function pushCommitFiles(commit: { added?: string[]; modified?: string[]; removed?: string[] }): Array<{ filename: string; status: string; additions: number; deletions: number; changes: number }> {
  const out: Array<{ filename: string; status: string; additions: number; deletions: number; changes: number }> = [];
  const push = (names: string[] | undefined, status: string) => {
    for (const filename of names ?? []) {
      if (out.length >= PUSH_FILES_CAP) return;
      if (typeof filename === "string" && filename) out.push({ filename, status, additions: 0, deletions: 0, changes: 0 });
    }
  };
  push(commit.added, "added");
  push(commit.modified, "modified");
  push(commit.removed, "removed");
  return out;
}
