// The rows a server push delivered in the commit now running (any row the push
// carried, changed or not). syncTable reports them; the middleware opens a
// frame around a sync commit and keeps the ids, so it knows which rows this
// page has had the server's word on since it booted (a row only hydrated from
// the shared cache has not: sameValueWrites).
const frames: Array<(field: string, ids: readonly string[]) => void> = [];

export function noteServerRows(field: string, ids: readonly string[]): void {
  frames[frames.length - 1]?.(field, ids);
}

export function withServerRows<T>(onRows: (field: string, ids: readonly string[]) => void, fn: () => T): T {
  frames.push(onRows);
  try {
    return fn();
  } finally {
    frames.pop();
  }
}
