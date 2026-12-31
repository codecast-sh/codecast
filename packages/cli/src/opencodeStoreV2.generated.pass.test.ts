// A seeded random walk over one session used in 1.x and in 2.x: prompts in either version, the 2.x import, undos in
// either, and the daemon reading or restarting at random moments. After every read, each message of the list the
// reader must show (the model's `expected()`) has reached the conversation, messages reach it in the order they were
// made, and nothing goes out twice except the last message already sent, which a pass sends again on purpose (its body
// may have grown) and which a restart sends along with everything else. A failing seed is rerun by its number.
import { expect, test } from "bun:test";
import { opencodeSyncedCountsForTests } from "./daemon.js";
import { opencodePassHarness } from "./test-helpers/opencodePass.js";
import { DualSession } from "./test-helpers/opencodeDual.js";

const { server, pass, openStore, nextId } = opencodePassHarness("oc-v2-gen-");

/** mulberry32: small, seeded, the same numbers on every machine */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SEEDS = Array.from({ length: 60 }, (_, i) => i + 1);
const STEPS = 28;

for (const seed of SEEDS) {
  test(`seed ${seed}: every kept message arrives, in order, without being sent twice`, async () => {
    const next = random(seed);
    const pick = (n: number) => Math.floor(next() * n);
    const s = new DualSession(openStore(), nextId("gen"));
    const srv = server();
    const cache: Record<string, string> = {};
    const delivered = new Set<string>();
    const firstSeen: string[] = [];
    let restarted = false;
    const log: string[] = [];

    const read = async () => {
      srv.batches.length = 0;
      await pass(s.id, srv.syncService, cache);
      const sent = srv.batches.flat();
      const list = s.expected();
      const context = `seed ${seed}, steps: ${log.join(" ")}`;
      expect({ context, duplicates: sent.length - new Set(sent).size }).toEqual({ context, duplicates: 0 });
      if (list.length > 0) {
        const again = sent.filter((id) => delivered.has(id));
        const lastDelivered = [...list].reverse().find((id) => delivered.has(id));
        if (!restarted) expect({ context, again }).toEqual({ context, again: again.length === 0 ? [] : [lastDelivered as string] });
        for (const id of sent) if (!delivered.has(id)) { delivered.add(id); firstSeen.push(id); }
        expect({ context, missing: list.filter((id) => !delivered.has(id)) }).toEqual({ context, missing: [] });
        expect({ context, inOrder: firstSeen }).toEqual({ context, inOrder: [...firstSeen].sort() });
      }
      restarted = false;
    };

    s.typeIn1x();
    for (let step = 0; step < STEPS; step++) {
      const op = pick(12);
      if (op <= 2) { s.typeIn1x(); log.push("1x"); }
      else if (op <= 5 && s.upgraded) { s.typeIn2x(); log.push("2x"); }
      else if (op === 6 && !s.upgraded) { s.upgrade(); log.push("upgrade"); }
      else if (op === 7 && s.v1.length > 0) { s.undoIn1x(1 + pick(2)); log.push("undo1x"); }
      else if (op === 8 && s.upgraded && s.v2.length > 0) { s.undoIn2x(1 + pick(2)); log.push("undo2x"); }
      else if (op === 9) { opencodeSyncedCountsForTests.clear(); restarted = true; log.push("restart"); }
      else { await read(); log.push("read"); }
    }
    await read();
    log.push("read");
    await read();
  });
}
