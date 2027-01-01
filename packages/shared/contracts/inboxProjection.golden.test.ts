import { describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import {
  INBOX_PROJECTION_VERSION,
  INBOX_WINDOW_CAPS,
  digestProjection,
  fnv1a32,
  inboxSortTimeOfRow,
  type InboxBucket,
  type InboxTruncation,
  type ProjectableInboxRow,
} from "./inboxProjection";
import { projectInbox } from "./inboxPlacement";
import { expandFixtureRows, resolveEpochRelative, type FixtureRowSpec } from "./__fixtures__/inboxProjectionGen";

// GOLDEN FIXTURES for the shared inbox projection (sync-convergence C3,
// "Validation plan"). Each file holds input rows and the expected membership,
// placement (bucket, work_state, fold), tally, truncation and digest that the
// shared module must produce for them — on Convex, in the web store, on
// mobile and in the daemon alike.
//
// The fixture set is TIED TO THE VERSION CONSTANT: GOLDEN_HASH_BY_VERSION pins
// a hash of every expected block under the version it belongs to. A behavior
// change fails the fixtures; regenerating them changes the hash, and the hash
// only matches again once INBOX_PROJECTION_VERSION is bumped and a new entry
// is added. Bumping the version without regenerating fails too (no entry).
// Either way a projection change cannot ship silently: the server and every
// client gate their compare on this constant (C6).
//
// Regenerate DELIBERATELY after an intended rule change:
//   INBOX_GOLDEN_REGEN=1 bun test packages/shared/contracts/inboxProjection.golden.test.ts
// then bump the version, add its hash below, and show the fixture diff in
// the same commit.

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__", "inboxProjection");
const REGEN = process.env.INBOX_GOLDEN_REGEN === "1";

// The fixture epoch: minute-aligned, so "E" is a valid inboxEpoch.
const FIXTURE_EPOCH = 1_800_000_000_000;

const GOLDEN_HASH_BY_VERSION: Record<number, string> = {
  2: "e72f762fac4e3f41",
  3: "658e57e266be626a",
  4: "7af701cea3a64c02",
  5: "5c58a1d04036be6a",
  6: "838995f0ac3d38ba",
  // v7: agent_status_boundary — a settle produced by a resume, a clear or a
  // manual compact carries no verdict of its own (ct-49533).
  7: "aa6af9ced0a0d0d2",
  // v8: every expected block now names each member's in-bucket sort stamp and
  // the freshest-first order it produces — the shared per-class sort time and
  // the creation grace (ct-49550).
  8: "f4780d48f6371246",
  // v9: a stopped agent whose row declares done files under done; with queued
  // work behind it, it still needs a human (isExitAfterDone).
  9: "95cf1e642bba5962",
  // v10: an owned row holds its window seat on the owner row alone — the
  // `ownedold` and `ownedfailed` fixtures are members now, because assignment
  // puts a session in that person's inbox whatever state it is in.
  10: "f7e7f5fe5a214990",
  // v11: a role's sessions ride the role's standing session and leave needs
  // input; the standing session surfaces once something rides it; an escalated
  // session stands alone in needs input (the new `roles` fixture). No older
  // fixture moved.
  11: "7d991164c1cd119a",
  // v12: an escalation reaches the person through the role (R1, revised). In
  // `roles`, the two escalated sessions now ride the role and the role's
  // standing session files in needs input with everything under it; the new
  // `growth_direct` row is the child's own card, and the new
  // `stashed_role_escalated` row stays stashed with its role. No older fixture
  // moved.
  12: "cc7dfd659f0c1501",
  13: "9d3297f417ee3752",
  // v14: escalation removed (org-staffing.md S28); a role's card files by its
  // own facts, and an asking standing session is not hidden.
  14: "d036ac035b87a1bb",
  // v15: a session a person started holds NEW for its first
  // INBOX_CREATE_GRACE_MS whatever it is doing. In `sort-classes`, the
  // freshly born working row `workborn` files under new. No other fixture moved.
  15: "a4c19200765bdfca",
  // v16: the fresh hold covers only a working row; a settled fresh row files
  // by its own state. `workborn` is working, so no fixture moved.
  16: "a4c19200765bdfca",
  // v17: the fresh hold removed; placement is v14's again.
  17: "d036ac035b87a1bb",
  // v18: a dormant row sorts by when it parked, oldest first, rather than by
  // the wake it sleeps on. In `buckets` and `sort-classes` only the dormant
  // sort_at and sort_order moved; no placement did.
  18: "842058368e90ebf4",
  // v19: a hosted row settles without the idle grace. No fixture holds a
  // hosted row, so none moved.
  19: "842058368e90ebf4",
  20: "842058368e90ebf4",
  // v21 (a child's ask decays with child_asking_until) moved no fixture.
  // v22: a workflow run's own log is never a member (isRunLog). The new
  // `run-logs` fixture: its three logs are out, the hosting session is in.
  // No older fixture moved.
  22: "47f15077eeeeec75",
  // v23: a standing session whose live work is a nested subagent (child_live)
  // files by its own state: the `nested_role` row in roles.json.
  23: "873f7c5eaedf6e64",
  // v24: a session imported from history holds a recent seat only while its
  // activity is recent (isStaleHistoryImport); no fixture row is an import.
  24: "873f7c5eaedf6e64",
  // v25: a hibernated session files by the verdict it carries, not as dormant.
  25: "820dddba656a01dc",
  // v26: a flow station the person adopted stands alone (adopted.json).
  26: "118ba0e91820a47d",
  27: "118ba0e91820a47d",
  // v28: the first row past the fold's gap folds (the edge rows in fold,
  // teammates and windows).
  28: "817c90c9dd300267",
  // v29: a server-seen wake and a daemon-less pinned dormant with a verified
  // wake park, unless a turn opened after the pin, and a fresh pin speaks over
  // a settled idle; a task blocker is exact, a wait lives 72h, a run follows
  // its heartbeat (the pinned_dormant, pinned_done and dormant_claim rows in
  // buckets.json).
  29: "cc88df91db5d8a97",
  // v30: the owners model on rows stamped owners_model (owners.json):
  // nothing rides, and a wait an agent owner answers files as working.
  30: "9781dfc51b7e955b",
  // v31: a pinned block holds through hibernation, over a trigger, a done
  // settle and an anchor's hiding (the hibernated_blocked rows in buckets.json).
  31: "6bee8d665370845a",
  // v32: the settle classifier's machine_wait parks behind a verified wake
  // and stays needs_input without one (the machine_wait rows in buckets.json).
  32: "9d3cb44d4441068b",
  // v33: a wait an agent owner answers files dormant, not working (the owned
  // waiting rows in owners.json); a refuted done claim and a handed settle
  // have no fixture rows.
  33: "2f53ba1538d3d1d3",
  // v34: a pinned block holds over the daemon's waiting (the waiting_blocked
  // row in buckets.json). No older fixture moved.
  34: "aa69ec715659feeb",
  // v35: a fire-and-forget session under its birth hide is in no list, running
  // or retired, and one a block brought back files by its facts (the faf_ rows
  // in buckets.json). No older fixture moved.
  35: "d16c0c9a3eca109e",
  // v36: a pinned standing session files under pinned, where the palette says
  // it is (ct-111003); anchor_quiet loses its pin and anchor_pinned carries it.
  36: "a141985bf09e904b",
  // v37: a fleet worker still holding its slot is a server-seen wake
  // (parked_wake_kind "worker"), so a machine_wait settle behind it files
  // dormant (settled_machine_wait_on_worker in buckets.json). No older fixture moved.
  37: "b8ae09b78290c5b3",
  // v38: a machine-opened turn keeps the dormant or done pin before it unless
  // its settle verdict asks (rowPinCarried, ct-112385); no fixture moves.
  38: "b8ae09b78290c5b3",
  // v39 (ct-112915): the carry no longer compares the pin's server time with the turn's machine time; no fixture moved.
  39: "b8ae09b78290c5b3",
  // v40 (ct-112911): a priority's own session its priority holds asleep is an
  // exact server-seen wake (parked_wake_kind "priority"), so its dormant pin
  // keeps Sleeping past 72h (pinned_dormant_priority_asleep_4d). No older fixture moved.
  40: "4bf8f2dd7ef43303",
  // v41: a run stamp counts whether or not its session's pane still beats
  // (ct-112910); no fixture moves.
  41: "4bf8f2dd7ef43303",
  // v42 (ct-113547, ct-113548): a priority's sleep is the person's snooze, so a
  // settle verdict that asks no longer surfaces its session
  // (pinned_done_priority_aside_verdict_asks); an armed --spawn trigger the
  // session created is an exact wake (pinned_dormant_spawn_trigger_3h). No older fixture moved.
  42: "58090f566a3a0e0a",
  // v43 (ct-116717): a session its machine does not serve keeps its dormant or
  // done pin while only machines wait on it (machine-away.json, new). No older fixture moved.
  43: "84a372bf43286f1b",
  // v44 (ct-117726): a standing session is out of hidden while a person's
  // message waits in its queue (anchor_person_waiting, new); a machine's
  // leaves it hidden (anchor_machine_waiting, new). No older row moved.
  44: "8baa2012dcca6d8c",
  // v45: a fire-and-forget session a person closed after its start is no longer
  // under its birth hide, so it files stashed (faf_closed_later, new). No older row moved.
  45: "25c4419d2d48f8dd",
  46: "6b680af1ba39c5c1",
  47: "16c9b783fb967967",
  48: "f919474685a3026e",
  49: "f919474685a3026e",
  // v50 (ct-117011): a session with no messages whose start was refused needs
  // input though its brief is queued (refused-start). No older fixture moved.
  50: "ae1823eb233b04c7",
  // v51: a machine turn's resume hint leaves a dormant pin carried while a wake stands (hinted, new). No older row moved.
  51: "fb4411d0e118d188",
  // v52 (ct-122138): stops codecast continues by itself. No older fixture moved.
  52: "fb4411d0e118d188",
  53: "fb4411d0e118d188",
  // v54 (ct-120153): a subagent its parent's end released holds no nested seat
  // once finished (finishedChild). No fixture row is released from a parent, so none moved.
  54: "fb4411d0e118d188",
  // v55 (ct-122690): a done pin outranks a worker at rest. No fixture row has both, so none moved.
  55: "fb4411d0e118d188",
  // v56: a settle judged done stays done when its process exits. No fixture row has both, so none moved.
  56: "fb4411d0e118d188",
  // v57: an open terminal dialog asks until its process stops. No fixture row shows one, so none moved.
  57: "fb4411d0e118d188",
  // v58: an ask surfaces under a priority resting on the system's word. No fixture row has that stamp, so none moved.
  58: "fb4411d0e118d188",
  // v59: a limit stop nobody pinned files dormant on a standing wake. No fixture row has that stop, so none moved.
  59: "fb4411d0e118d188",
  // v60: a message its terminal will not take needs the person. No fixture row has that hold, so none moved.
  60: "fb4411d0e118d188",
  // v61: the same wait counted from the turn's end. None moved.
  61: "fb4411d0e118d188",
  // v62: a worker asleep behind an armed trigger is an exact wake. No fixture row has that stamp, so none moved.
  62: "fb4411d0e118d188",
  // v63: a blocked pin judged a machine wait after it was written rests behind a wake, "You:" line and all. The waits fixture's row of that shape moves to dormant.
  63: "064a3e9f2f0e5cff",
};

type Expected = {
  truncated: InboxTruncation[];
  tally: { shown: Record<InboxBucket, number>; folded: Record<InboxBucket, number> };
  set_digest: string;
  placements: Record<string, [bucket: string, work_state: string, below_fold: boolean]>;
  // Each member's in-bucket sort stamp (shared inboxSortTimeOfRow, ct-49550),
  // written relative to the fixture epoch so the file reads as ages. Direction
  // free: a section the reader clears top-down orders by this ascending.
  sort_at: Record<string, number>;
  // The same rows in FRESHEST-FIRST key order per bucket — what the flat active
  // list, j/k and the working section render, creation grace included. Buckets
  // with one member are left out: they say nothing about order.
  sort_order: Record<string, string[]>;
};

type Fixture = {
  about: string;
  epoch: string | number;
  asking: string[];
  rows: FixtureRowSpec[];
  expected?: Expected;
};

function loadCases(): Array<{ name: string; file: string; fixture: Fixture; rows: ProjectableInboxRow[]; epoch: number; asking: Set<string> }> {
  return fs
    .readdirSync(DIR)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => {
      const file = path.join(DIR, f);
      const fixture = JSON.parse(fs.readFileSync(file, "utf-8")) as Fixture;
      const epoch = Number(resolveEpochRelative(fixture.epoch, FIXTURE_EPOCH));
      const rows = expandFixtureRows(fixture.rows, epoch) as unknown as ProjectableInboxRow[];
      // Asking ids are written as fixture tags; resolve them like row ids.
      const tagToId = new Map(rows.map((r) => [String(r._id), String(r._id)]));
      const asking = new Set(
        fixture.asking.map((tag) => {
          const resolved = expandFixtureRows([{ _id: tag }], epoch)[0]._id as string;
          if (!tagToId.has(resolved)) throw new Error(`${f}: asking tag ${tag} names no row`);
          return resolved;
        }),
      );
      return { name: f.replace(/\.json$/, ""), file, fixture, rows, epoch, asking };
    });
}

function actualFor(c: ReturnType<typeof loadCases>[number]): Expected {
  const p = projectInbox(c.rows, c.epoch, { asking: (id) => c.asking.has(id) });
  const placements: Expected["placements"] = {};
  const byId = new Map(c.rows.map((r) => [String(r._id), r]));
  const sort_at: Expected["sort_at"] = {};
  const inBucket = new Map<string, Array<{ id: string; key: number }>>();
  for (const id of [...p.placements.keys()].sort()) {
    const pl = p.placements.get(id)!;
    placements[id] = [pl.bucket, pl.work_state, pl.below_fold];
    const t = inboxSortTimeOfRow(byId.get(id)!, pl.work_state, c.epoch);
    sort_at[id] = t.at === 0 ? 0 : t.at - c.epoch;
    const list = inBucket.get(pl.bucket) ?? [];
    list.push({ id, key: t.key });
    inBucket.set(pl.bucket, list);
  }
  const sort_order: Expected["sort_order"] = {};
  for (const bucket of [...inBucket.keys()].sort()) {
    const list = inBucket.get(bucket)!;
    if (list.length < 2) continue;
    list.sort((a, b) => a.key - b.key || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    sort_order[bucket] = list.map((x) => x.id);
  }
  return { truncated: p.truncated, tally: p.tally, set_digest: p.set_digest, placements, sort_at, sort_order };
}

// One hash over every expected block, in file order: fnv1a32 over the
// canonical JSON of (name, expected), folded through the digest lanes so a
// change anywhere — a bucket, a fold bit, a tally, a truncation flag — moves it.
function fixtureHash(cases: Array<{ name: string; expected: Expected }>): string {
  return digestProjection(cases.map((c) => [c.name, JSON.stringify(c.expected), false] as const));
}

const cases = loadCases();

if (REGEN) {
  for (const c of cases) {
    const next = { ...c.fixture, expected: actualFor(c) };
    fs.writeFileSync(c.file, JSON.stringify(next, null, 2) + "\n");
  }
  const hash = fixtureHash(cases.map((c) => ({ name: c.name, expected: actualFor(c) })));
  console.log(`[inboxProjection golden] regenerated ${cases.length} fixtures; GOLDEN_HASH_BY_VERSION[${INBOX_PROJECTION_VERSION}] = "${hash}"`);
}

describe("inbox projection golden fixtures", () => {
  it("covers every bucket, every truncation window and the fold", () => {
    const buckets = new Set<string>();
    const truncated = new Set<string>();
    let folded = 0;
    for (const c of cases) {
      const a = actualFor(c);
      for (const [, [bucket, , fold]] of Object.entries(a.placements)) {
        buckets.add(bucket);
        if (fold) folded++;
      }
      for (const t of a.truncated) truncated.add(t);
    }
    for (const b of ["questions", "pinned", "new", "needs_input", "done", "dormant", "working", "snoozed", "stashed", "dismissed", "hidden"]) {
      expect(buckets.has(b), `no fixture places a row in ${b}`).toBe(true);
    }
    // `idle` is in the alphabet for placeInboxRow callers (a killed row, a
    // blank dead one) but no projection MEMBER can land there: a blank row is
    // `new`, and a killed row is a member only through its pin, which outranks
    // the verdict. Pinned here so a rule change that opens the bucket is seen.
    expect(buckets.has("idle")).toBe(false);
    // Overflow of the two replicated-order windows is pinned here; the
    // dismissed, stashed and owned caps (cap and cap + 1) are owned by the
    // property suite (inboxProjection.property.test.ts, "every window cap").
    for (const w of ["recent", "pinned"]) expect(truncated.has(w), `no fixture overflows ${w}`).toBe(true);
    expect(folded).toBeGreaterThan(0);
  });

  for (const c of cases) {
    it(`byte-identical on ${c.name}`, () => {
      if (REGEN) return;
      expect(c.fixture.expected, `${c.name} has no expected block; run with INBOX_GOLDEN_REGEN=1`).toBeDefined();
      const actual = actualFor(c);
      expect(JSON.stringify(actual)).toBe(JSON.stringify(c.fixture.expected));
      // The digest in the file is the shared algorithm over the file's own
      // placements — a fixture cannot carry a digest its rows do not produce.
      const entries = Object.entries(actual.placements).map(([id, [bucket, , fold]]) => [id, bucket, fold] as const);
      expect(digestProjection(entries)).toBe(actual.set_digest);
    });
  }

  it("the pinned overflow fixture drops exactly the oldest pin", () => {
    const c = cases.find((x) => x.name === "pinned-overflow")!;
    const a = actualFor(c);
    expect(a.truncated).toEqual(["pinned"]);
    expect(Object.keys(a.placements).length).toBe(INBOX_WINDOW_CAPS.pinned + 1); // pins + fresh
    const pinIds = c.rows.filter((r) => r.inbox_pinned_at).map((r) => String(r._id));
    const oldest = pinIds.reduce((a, b) => {
      const ra = c.rows.find((r) => String(r._id) === a)!;
      const rb = c.rows.find((r) => String(r._id) === b)!;
      return (ra.inbox_pinned_at ?? 0) <= (rb.inbox_pinned_at ?? 0) ? a : b;
    });
    expect(a.placements[oldest]).toBeUndefined();
  });

  it("the recent overflow fixture keeps the pin outside the recent window", () => {
    const c = cases.find((x) => x.name === "recent-overflow")!;
    const a = actualFor(c);
    expect(a.truncated).toEqual(["recent"]);
    const pinned = c.rows.find((r) => r.inbox_pinned_at)!;
    expect(a.placements[String(pinned._id)]?.[0]).toBe("pinned");
    expect(Object.keys(a.placements).length).toBe(INBOX_WINDOW_CAPS.recent + 1);
  });

  it("the fixture hash is pinned under the current projection version", () => {
    if (REGEN) return;
    const hash = fixtureHash(cases.map((c) => ({ name: c.name, expected: c.fixture.expected! })));
    const pinned = GOLDEN_HASH_BY_VERSION[INBOX_PROJECTION_VERSION];
    expect(pinned, `no golden hash for projection v${INBOX_PROJECTION_VERSION}: regenerate and pin it`).toBeDefined();
    expect(hash).toBe(pinned);
    // The map never runs ahead of the constant: a hash for an unreleased
    // version means someone pinned fixtures without bumping the version.
    expect(Math.max(...Object.keys(GOLDEN_HASH_BY_VERSION).map(Number))).toBe(INBOX_PROJECTION_VERSION);
  });

  it("fnv1a32 is the reference FNV-1a over UTF-16 code units", () => {
    // Reference vectors (ASCII == code units): the empty string, "a", and a
    // long-enough phrase to exercise the multiply carry.
    expect(fnv1a32("")).toBe(0x811c9dc5);
    expect(fnv1a32("a")).toBe(0xe40c292c);
    expect(fnv1a32("hello world")).toBe(0xd58b3fa7);
  });
});
