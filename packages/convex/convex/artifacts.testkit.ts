// Minimal hand-rolled ctx in the style of docs.test.ts: enough db surface for
// the handlers under test, recording writes so assertions can inspect them.
export function makeCtx(rows: Array<Record<string, any>>, opts: { tokenUser?: string } = {}) {
  const byId = new Map(rows.map((r) => [r._id as string, r]));
  const patches: Array<{ id: string; patch: Record<string, any> }> = [];
  const inserts: Array<Record<string, any>> = [];
  // Comment rows only. submitComments also writes its rate-limit window, so an
  // index into every insert no longer means "the comment this test posted".
  const commentInserts: Array<Record<string, any>> = [];
  const deletes: string[] = [];
  const storageDeletes: string[] = [];
  // Sub-mutations (notificationRouter.emit) recorded by args only.
  const mutations: Array<Record<string, any>> = [];

  const query = (_table: string) => {
    let filtered = rows.filter((r) => !deletes.includes(r._id) && (!r._table || r._table === _table));
    return {
      withIndex(_name: string, cb: (q: any) => any) {
        const eqs: Record<string, any> = {};
        const q = {
          eq(field: string, value: any) {
            eqs[field] = value;
            return q;
          },
        };
        cb(q);
        filtered = filtered.filter((r) => Object.entries(eqs).every(([k, v]) => r[k] === v));
        const reads = { first: async () => filtered[0] ?? null, take: async (n: number) => filtered.slice(0, n), collect: async () => filtered };
        return { ...reads, order: () => reads };
      },
    };
  };

  return {
    ctx: {
      db: {
        query,
        get: async (id: string) => byId.get(id) ?? rows.find((r) => r._id === id) ?? null,
        patch: async (id: string, patch: Record<string, any>) => {
          patches.push({ id, patch });
          const row = byId.get(id) ?? rows.find((r) => r._id === id);
          Object.assign(row!, patch);
        },
        insert: async (_table: string, doc: Record<string, any>) => {
          const _id = `art_${inserts.length}`;
          inserts.push({ _id, table: _table, ...doc });
          if (_table === "artifact_comments") commentInserts.push({ _id, table: _table, ...doc });
          rows.push({ _id, _table, ...doc });
          return _id;
        },
        delete: async (id: string) => {
          deletes.push(id);
        },
        normalizeId: (_table: string, id: string) =>
          rows.some((r) => r._id === id && r._table === _table) ? id : null,
      },
      storage: {
        delete: async (id: string) => {
          storageDeletes.push(id);
        },
      },
      runMutation: async (_fn: unknown, args: Record<string, any>) => {
        mutations.push(args);
      },
    },
    patches,
    inserts,
    commentInserts,
    deletes,
    storageDeletes,
    mutations,
  };
}

export const existingRow = {
  _table: "artifacts",
  _id: "a1",
  slug: "abcdefghijkl",
  user_id: "u1",
  title: "Old title",
  source_path: "/tmp/report.html",
  storage_id: "st_old",
  size: 100,
  version: 3,
  created_at: 1000,
  updated_at: 2000,
};
