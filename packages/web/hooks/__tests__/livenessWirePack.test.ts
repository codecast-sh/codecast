import { describe, expect, it } from "bun:test";
import { splitInboxLiveness } from "@codecast/convex/convex/conversations";
import { WIRE_MAP_PART_MAX, livenessMapOf, packLivenessResult, type SplitCache } from "@codecast/shared/contracts/inboxSplit";
import { rebuildSplitPayload, seedSplitCache } from "../useSplitQuery";

// A team board past Convex's 1024-field object limit (1025 rows failed every
// teamSessionsLiveness run on 2026-12-07): every object on the wire stays
// under the limit, and the client rebuilds the whole map from it.
const rows = (n: number, at: number) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i}`, { bucket: "working", last_heartbeat: at, i }]));
const maxFields = (v: unknown): number => {
  if (!v || typeof v !== "object") return 0;
  const own = Array.isArray(v) ? 0 : Object.keys(v).length;
  return Math.max(own, ...Object.values(v).map(maxFields));
};

describe("liveness map on the wire", () => {
  it("an unsplit payload stays under the field limit and reads back whole", () => {
    const liveness = rows(2_100, Date.now());
    const wire = packLivenessResult({ liveness, projection: { v: 1 } });
    expect(maxFields(wire)).toBeLessThanOrEqual(WIRE_MAP_PART_MAX);
    expect(livenessMapOf(wire)).toEqual(liveness);
  });

  it("a split payload with more hot rows than the limit rebuilds, and a seeded cache vouches for the next push", () => {
    const liveness = rows(1_500, Date.now());
    const split = splitInboxLiveness({ liveness, projection: null });
    expect(maxFields(split)).toBeLessThanOrEqual(WIRE_MAP_PART_MAX);
    const cache: SplitCache<any> = new Map();
    expect(rebuildSplitPayload("liveness", split, cache)?.liveness).toEqual(liveness);

    const cold = rows(1_200, Date.now() - 24 * 3600_000);
    const fresh: SplitCache<any> = new Map();
    seedSplitCache("liveness", packLivenessResult({ liveness: cold }), fresh);
    expect(rebuildSplitPayload("liveness", splitInboxLiveness({ liveness: cold }), fresh)?.liveness).toEqual(cold);
  });
});
