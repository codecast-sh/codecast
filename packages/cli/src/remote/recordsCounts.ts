/**
 * How often this machine renewed a sign-in on a machine kept for its records, and how often it refused another copy
 * there. The daemon's heartbeat takes the counts to the server as three numbers: nothing here names a machine, an
 * address, a file, a path or an account.
 *
 * One letter per attempt in a file, since the daemon, the mirror process and typed commands all copy. The daemon sets
 * the file aside, reads it, and removes exactly what it read once the server has taken the beat. A beat the server took
 * and whose answer never arrived is counted twice. Counting never throws: no copy waits for it or fails over it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "../config/configDir.js";

/** "unread": refused because the machine's reservation could not be read, not because it is known to be kept. */
export type RecordsCopies = { renewed: number; refused: number; unread: number };

const LETTER: Record<keyof RecordsCopies, string> = { renewed: "n", refused: "r", unread: "u" };
/** The most the server takes in one beat (convex/lib/recordsCopies.ts); with the daemon stopped, counting ends here. */
const MOST = 10_000;

const counting = () => path.join(defaultConfigDir(), "records-copies");
const sending = () => `${counting()}.sending`;

export function countCopy(what: keyof RecordsCopies): void {
  try {
    if ((fs.statSync(counting(), { throwIfNoEntry: false })?.size ?? 0) < MOST) fs.appendFileSync(counting(), LETTER[what], { mode: 0o600 });
  } catch { /* a count is never worth a copy */ }
}

export interface TakenCopies {
  counts: RecordsCopies;
  /** The beat is over: with `accepted` its numbers are removed, else the next beat carries them again. Later calls do nothing. */
  done(accepted: boolean): void;
}

let out = false;

/**
 * What the next beat carries, or nothing when all three are 0 or another beat still holds them. With `off` (telemetry
 * turned off) everything counted so far is dropped; undefined says it is not known yet, and leaves the counts alone.
 */
export function takeCopies(off: boolean | undefined): TakenCopies | undefined {
  if (off === undefined || out) return undefined;
  try {
    if (off) {
      for (const f of [counting(), sending()]) fs.rmSync(f, { force: true });
      return undefined;
    }
    // Left over: a beat that did not land, or a daemon that ended before its answer.
    if (!fs.existsSync(sending())) {
      if (!fs.existsSync(counting())) return undefined;
      fs.renameSync(counting(), sending());
    }
    const read = fs.readFileSync(sending(), "utf-8").slice(0, MOST);
    const of = (what: keyof RecordsCopies) => read.split(LETTER[what]).length - 1;
    const counts = { renewed: of("renewed"), refused: of("refused"), unread: of("unread") };
    if (!counts.renewed && !counts.refused && !counts.unread) {
      fs.rmSync(sending(), { force: true });
      return undefined;
    }
    out = true;
    let over = false;
    return {
      counts,
      done(accepted) {
        if (over) return;
        over = true;
        out = false;
        if (!accepted) return;
        try {
          // A letter written while the file was being set aside belongs to the next beat.
          const rest = fs.readFileSync(sending(), "utf-8").slice(read.length);
          fs.rmSync(sending(), { force: true });
          if (rest) fs.appendFileSync(counting(), rest, { mode: 0o600 });
        } catch { /* sent again with the next beat */ }
      },
    };
  } catch {
    return undefined;
  }
}
