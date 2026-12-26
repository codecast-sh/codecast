// One OpenCode session that a person uses in 1.x and in 2.x by turns, on one database, with a model of what each copy
// holds. The 2.x import runs once (`upgrade`), keeps ids and times, and from then on each version writes only its own
// tables. `expected()` is the list the reader must show, written out plainly from the model: the 2.x list, plus the 1.x
// messages made after the newest message both copies hold, in time order (2.x first at a tie). Test helper only.
import type { Database } from "bun:sqlite";
import { addV1Message, addV2Session, addV2Text, createV1Store, createV2Store, type TextMessage } from "./opencodeV2Store.js";

export class DualSession {
  /** what each copy holds now, oldest first */
  v1: TextMessage[] = [];
  v2: TextMessage[] = [];
  upgraded = false;
  private clock = 1000;
  private count = 0;

  constructor(readonly db: Database, readonly id: string, opts: { directory?: string; directoryIn2x?: string; createV1?: boolean } = {}) {
    this.directory = opts.directory ?? "/repo";
    this.directoryIn2x = opts.directoryIn2x ?? this.directory;
    if (opts.createV1 !== false) {
      createV1Store(db);
      db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?, ?, 't', 1000, 1000)").run(id, this.directory);
    }
  }
  readonly directory: string;
  readonly directoryIn2x: string;

  /** A new message: ids and times only go up, as they do in OpenCode. */
  make(role: "user" | "assistant", text?: string): TextMessage {
    this.count += 1;
    this.clock += 10;
    const id = `msg_${String(this.count).padStart(4, "0")}`;
    return { id, role, text: text ?? `${role} ${id}`, at: this.clock };
  }

  /** A prompt and its answer typed in 1.x (before or after the upgrade: 1.x writes its own tables either way). */
  typeIn1x(...roles: ("user" | "assistant")[]): TextMessage[] {
    const made = (roles.length ? roles : ["user", "assistant"] as const).map((role) => this.make(role));
    for (const m of made) { addV1Message(this.db, { ...m, session: this.id }); this.v1.push(m); }
    this.db.query("UPDATE session SET time_updated = ? WHERE id = ?").run(this.clock, this.id);
    return made;
  }

  /** The same typed in 2.x. */
  typeIn2x(...roles: ("user" | "assistant")[]): TextMessage[] {
    if (!this.upgraded) throw new Error("2.x has no session before the upgrade");
    const made = (roles.length ? roles : ["user", "assistant"] as const).map((role) => this.make(role));
    for (const m of made) { addV2Text(this.db, this.id, m, this.nextSeq()); this.v2.push(m); }
    this.db.query("UPDATE session_v2 SET time_updated = ? WHERE id = ?").run(this.clock, this.id);
    return made;
  }

  /** The 2.x import of what 1.x holds now. */
  upgrade(): void {
    createV2Store(this.db);
    addV2Session(this.db, { id: this.id, directory: this.directoryIn2x, title: "t", created: 1000, updated: this.clock });
    this.v1.forEach((m, seq) => addV2Text(this.db, this.id, m, seq));
    this.v2 = [...this.v1];
    this.upgraded = true;
  }

  /** 1.x's undo: the last `k` messages of its copy are deleted. */
  undoIn1x(k: number): void {
    for (const m of this.v1.splice(Math.max(0, this.v1.length - k))) {
      this.db.query("DELETE FROM part WHERE message_id = ?").run(m.id);
      this.db.query("DELETE FROM message WHERE id = ?").run(m.id);
    }
    this.db.query("UPDATE session SET time_updated = ? WHERE id = ?").run(++this.clock, this.id);
  }

  /** 2.x's undo: the same, in its tables. */
  undoIn2x(k: number): void {
    for (const m of this.v2.splice(Math.max(0, this.v2.length - k))) {
      this.db.query("DELETE FROM session_part WHERE message_id = ?").run(m.id);
      this.db.query("DELETE FROM session_message WHERE id = ?").run(m.id);
    }
    this.db.query("UPDATE session_v2 SET time_updated = ? WHERE id = ?").run(++this.clock, this.id);
  }

  private nextSeq(): number {
    return (this.db.query("SELECT COALESCE(MAX(seq), -1) + 1 AS next FROM session_message WHERE session_id = ?").get(this.id) as { next: number }).next;
  }

  /** The ids the reader must show, in order. */
  expected(): string[] {
    const in2x = new Set(this.v2.map((m) => m.id));
    const order = (a: TextMessage, b: TextMessage) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const shared = this.v1.filter((m) => in2x.has(m.id)).sort(order);
    const cut = shared[shared.length - 1];
    const later = this.v1.filter((m) => !in2x.has(m.id) && (!cut || order(m, cut) > 0));
    if (!this.upgraded) return this.v1.map((m) => m.id);
    return [...this.v2.map((m) => ({ m, rank: 0 })), ...later.map((m) => ({ m, rank: 1 }))]
      .sort((a, b) => a.m.at - b.m.at || a.rank - b.rank || (a.m.id < b.m.id ? -1 : a.m.id > b.m.id ? 1 : 0))
      .map((x) => x.m.id);
  }
}
