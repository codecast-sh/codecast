// Heartbeat fields as the server keeps them. Any daemon version may send anything, and an odd value never fails the heartbeat.

/** The non-empty strings of a reported list, at most `max`; undefined when no list was sent. */
export function heartbeatStringList(value: unknown, max: number): string[] | undefined {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string" && x.length > 0).slice(0, max) : undefined;
}

export function heartbeatUpdateStatus(value: any): { state: "installing" | "failed"; error?: string; at?: number } | undefined {
  if (value?.state !== "installing" && value?.state !== "failed") return undefined;
  return {
    state: value.state,
    error: typeof value.error === "string" ? value.error.slice(-500) : undefined,
    at: typeof value.at === "number" ? value.at : undefined,
  };
}
