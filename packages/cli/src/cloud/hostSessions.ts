/**
 * The live sessions a device runs, read from cloud:hostSessionsPage a page at
 * a time. One read of every active row (cloud:hostSessions) runs past the
 * 64 MB a Convex query may use on a device with a long history; that query
 * is still asked when the backend predates the paged one.
 */
export type HostSessionsQuery = (name: string, args: Record<string, unknown>) => Promise<any>;

const MAX_PAGES = 200;

export async function fetchHostSessions<Row = any>(query: HostSessionsQuery, apiToken: string | undefined, deviceId: string): Promise<Row[]> {
  const rows: any[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    let res: { rows: any[]; cursor: string | null; done: boolean };
    try {
      res = await query("cloud:hostSessionsPage", { api_token: apiToken, device_id: deviceId, cursor });
    } catch (err) {
      if (page === 0 && /Could not find public function/i.test(String((err as Error)?.message ?? err))) {
        const all = await query("cloud:hostSessions", { api_token: apiToken, device_id: deviceId });
        if (!Array.isArray(all)) throw new Error("cloud:hostSessions returned no roster");
        return all as Row[];
      }
      throw err;
    }
    if (!res || !Array.isArray(res.rows)) throw new Error("cloud:hostSessionsPage returned no roster");
    rows.push(...res.rows);
    if (res.done || !res.cursor) {
      return rows.sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0)) as Row[];
    }
    cursor = res.cursor;
  }
  throw new Error(`cloud:hostSessionsPage did not finish within ${MAX_PAGES} pages`);
}
