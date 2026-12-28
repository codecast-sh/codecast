/**
 * This machine's own reservation (devices.reserved_for), for the work a daemon does here by itself. It is read and
 * judged as a host's is (browser/cloudHost.ts reservationIn, remote/recordsHost.ts copiesToEntry): the last one read
 * counts while the server is out of reach, and one never read counts as kept for its records until it answers.
 *
 * Asked of the server at most once per ASK_MS for the whole machine, or per RETRY_MS while it does not answer, and
 * written down only when the answer changed.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { reservationIn, reservationRows, type ReservationRead } from "./browser/cloudHost.js";
import { codecastPath } from "./codecastDir.js";
import { deviceId } from "./remote/device.js";
import { copiesToEntry } from "./remote/recordsHost.js";

const ASK_MS = 5 * 60_000;
const RETRY_MS = 60_000;

const file = () => codecastPath("own-reservation.json");

export class OwnReservation {
  private last: ReservationRead | null = null;
  private askAgainAt = 0;
  private asking: Promise<void> | null = null;

  constructor(private readonly deps: { rows?: typeof reservationRows; id?: () => string; now?: () => number } = {}) {}

  /** Why this machine is kept for its records, or null. */
  async recordsReason(): Promise<string | null> {
    if (!this.last) {
      const kept = await fs.promises.readFile(file(), "utf-8").then((t) => (JSON.parse(t) ?? {}) as ReservationRead).catch(() => ({}));
      this.last ??= kept; // asked for after the read: a caller beside this one may have the server's answer by now
    }
    const now = (this.deps.now ?? Date.now)();
    if (now >= this.askAgainAt) await (this.asking ??= this.ask(now).finally(() => { this.asking = null; }));
    if (copiesToEntry(this.last).home) return null;
    return this.last.reservedFor ? `this machine is kept for its records (${this.last.reservedFor})` : "this machine's reservation could not be read yet";
  }

  private async ask(now: number): Promise<void> {
    const id = (this.deps.id ?? deviceId)();
    const read = reservationIn(await (this.deps.rows ?? reservationRows)().catch(() => null), (d) => d.device_id === id, now);
    this.askAgainAt = now + (read ? ASK_MS : RETRY_MS);
    // A roster without this machine says nothing new of one whose reservation was read before.
    if (!read || (!read.reservationReadAt && this.last?.reservationReadAt)) return;
    const changed = read.reservedFor !== this.last?.reservedFor || !(this.last?.reservationReadAt || this.last?.reservationAskedAt);
    this.last = read;
    if (!changed) return;
    const tmp = `${file()}.${process.pid}`;
    try {
      await fs.promises.mkdir(path.dirname(file()), { recursive: true });
      await fs.promises.writeFile(tmp, JSON.stringify(read), { mode: 0o600 });
      await fs.promises.rename(tmp, file());
    } catch { /* the answer in hand stands; the next start asks again */ }
  }
}
