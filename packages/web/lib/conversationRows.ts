/** Store tables are immutable snapshots. Their readers share one grouping;
 * replacing the table invalidates it, including row edits, moves and removals. */
type ConversationRow = { conversation_id?: string };
const indexes = new WeakMap<object, Map<string | undefined, ConversationRow[]>>();
const EMPTY: never[] = [];

export function conversationRows<T extends ConversationRow>(table: Readonly<Record<string, T>>, conversationId: string | undefined): T[] {
  if (!conversationId) return EMPTY;
  let index = indexes.get(table);
  if (!index) {
    index = new Map();
    for (const row of Object.values(table)) {
      const rows = index.get(row.conversation_id);
      if (rows) rows.push(row); else index.set(row.conversation_id, [row]);
    }
    indexes.set(table, index);
  }
  return (index.get(conversationId) as T[] | undefined) ?? EMPTY;
}
