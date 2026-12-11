import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chipBucketFilters, chipFilterOpts, chipMatchesSession, chipProjectFilters, convBucketMap, useInboxStore, type InboxSession } from "../inboxStore";
import { clickBucketChip, clickProjectChip } from "../chipFilterClicks";
import { countFilterMatches, previewFilterCount, type FilterTermRef } from "../filterPreview";
import { filterTermKind, passesFilterTerms } from "../filterTerms";
import { machineChipKey, priorityChipKey, workProjectChipKey } from "../workProjects";
import { convexId, session } from "./bucketFixtures";

// The filter: include terms of one kind OR together, kinds AND (labels
// included), and any matching exclude rules a session out. A plain click
// makes one term the whole filter; ⇧ adds or removes one term and keeps the
// rest on both axes; ⌥ excludes. The ⇧ preview counts what a ⇧-click yields.

const ME = "user_me";
const LAUNCH = "bucket_launch";
const OPS = "bucket_ops";
const TOP3 = priorityChipKey(3);
const M1 = machineChipKey("m1");
const PJ = workProjectChipKey("pj1");

const priority = (id: string, rank: number) =>
  ({ _id: id, short_id: `pri-${id}`, title: id, status: "active", ai_rank: rank, person_pos: null, workspace: "team:t1", last_active_at: 0, user_id: ME, steps: [], mine: true, counts: { critical_done: 0, critical_total: 0 } });
const priorities = Object.fromEntries([1, 2, 3, 4, 5].map((r) => [`p${r}`, priority(`p${r}`, r)]));

const row = (tag: string, folder: string, extra: Partial<InboxSession> = {}): InboxSession =>
  session(convexId(tag), { project_path: `/Users/me/src/${folder}`, git_root: `/Users/me/src/${folder}`, user_id: ME, ...extra });

// billing: b1 (top 1, launch), b2 (top 4, ops), b3 (no priority, launch, m1)
// gateway: g1 (top 2, launch, m1), g2 (no priority)
// docs: d1 (top 3, launch, project pj1), d2 (no label)
const rows = [
  row("b1", "billing", { priority_id: "p1" }),
  row("b2", "billing", { priority_id: "p4" }),
  row("b3", "billing", { owner_device_id: "m1" }),
  row("g1", "gateway", { priority_id: "p2", owner_device_id: "m1" }),
  row("g2", "gateway"),
  row("d1", "docs", { priority_id: "p3", project_id: "pj1" }),
  row("d2", "docs"),
];
const tagOf = (s: InboxSession) => s._id.replace(/0+$/, "");
const labelOf: Record<string, string> = { b1: LAUNCH, b2: OPS, b3: LAUNCH, g1: LAUNCH, d1: LAUNCH };
const bucketAssignments = Object.fromEntries(
  Object.entries(labelOf).map(([tag, bucket_id], i) => [`a${i}`, { _id: `a${i}`, conversation_id: convexId(tag), bucket_id, updated_at: 1 }]),
);
const bucketByConv = convBucketMap(bucketAssignments as any);

const baseState = {
  sessions: Object.fromEntries(rows.map((s) => [s._id, s])),
  priorities,
  priorityRanks: {},
  projects: { pj1: { _id: "pj1", title: "Launch site" } },
  tasks: {},
  plans: {},
  currentUser: { _id: ME },
  clientState: { ui: { active_team_id: "t1" } },
};
type Terms = { labels?: Array<[string, boolean?]>; projects?: Array<[string, boolean?]> };
const stateWith = ({ labels = [], projects = [] }: Terms) => {
  const [lh, ...lt] = labels;
  const [ph, ...pt] = projects;
  return {
    ...baseState,
    activeBucketFilter: lh?.[0] ?? null,
    bucketFilterExclude: !!lh?.[1],
    extraBucketFilters: lt.map(([id, exclude]) => ({ id, exclude: !!exclude })),
    activeProjectFilter: ph?.[0] ?? null,
    activeProjectPath: null,
    projectFilterExclude: !!ph?.[1],
    extraProjectFilters: pt.map(([id, exclude]) => ({ id, path: null, exclude: !!exclude })),
  };
};
const shown = (terms: Terms) => {
  const opts = chipFilterOpts(stateWith(terms) as any, bucketByConv);
  return rows.filter((s) => chipMatchesSession(s, opts)).map(tagOf);
};

describe("filter kinds", () => {
  it("names each term's kind by its axis and key", () => {
    expect(filterTermKind("label", LAUNCH)).toBe("label");
    expect(filterTermKind("project", "billing")).toBe("folder");
    expect(filterTermKind("project", PJ)).toBe("project");
    expect(filterTermKind("project", M1)).toBe("machine");
    expect(filterTermKind("project", TOP3)).toBe("priority");
    expect(filterTermKind("project", "ws:user:x")).toBe("workspace");
  });
});

describe("matching: OR within a kind, AND across kinds, any exclude rules out", () => {
  it("two folders show sessions in either", () => {
    expect(shown({ projects: [["billing"], ["gateway"]] })).toEqual(["b1", "b2", "b3", "g1", "g2"]);
  });

  it("a folder and a Top N show only sessions in that folder that serve a top priority", () => {
    expect(shown({ projects: [["billing"], [TOP3]] })).toEqual(["b1"]);
    expect(shown({ projects: [[TOP3], ["billing"], ["gateway"]] })).toEqual(["b1", "g1"]);
  });

  it("an excluded folder and a label show that label's sessions outside the folder", () => {
    expect(shown({ projects: [["billing", true]], labels: [[LAUNCH]] })).toEqual(["g1", "d1"]);
  });

  it("labels OR among themselves and AND with every other kind", () => {
    expect(shown({ labels: [[LAUNCH], [OPS]] })).toEqual(["b1", "b2", "b3", "g1", "d1"]);
    expect(shown({ labels: [[LAUNCH]], projects: [["billing"]] })).toEqual(["b1", "b3"]);
    expect(shown({ labels: [[LAUNCH]], projects: [[M1]] })).toEqual(["b3", "g1"]);
    expect(shown({ labels: [[LAUNCH]], projects: [[PJ]] })).toEqual(["d1"]);
  });

  it("a machine, a project and a Top N each AND with a folder", () => {
    expect(shown({ projects: [["billing"], [M1]] })).toEqual(["b3"]);
    expect(shown({ projects: [["docs"], [PJ]] })).toEqual(["d1"]);
    expect(shown({ projects: [["gateway"], [M1], [TOP3]] })).toEqual(["g1"]);
  });

  it("excludes alone hide what they match; an exclude beats a matching include", () => {
    expect(shown({ projects: [["billing", true], ["gateway", true]] })).toEqual(["d1", "d2"]);
    expect(shown({ labels: [[LAUNCH, true]] })).toEqual(["b2", "g2", "d2"]);
    expect(shown({ projects: [["billing"], [M1, true]] })).toEqual(["b1", "b2"]);
    expect(shown({ labels: [[LAUNCH]], projects: [[TOP3, true]] })).toEqual(["b3"]);
  });

  it("an empty filter passes everything; a session with no label fails a label include", () => {
    expect(shown({})).toEqual(rows.map(tagOf));
    expect(passesFilterTerms([], undefined)).toBe(true);
    expect(passesFilterTerms([{ id: LAUNCH, exclude: false }], undefined)).toBe(false);
    expect(passesFilterTerms([{ id: LAUNCH, exclude: true }], undefined)).toBe(true);
  });
});

describe("clicks across the two axes", () => {
  const reset = () => useInboxStore.setState({
    ...baseState,
    bucketAssignments,
    buckets: {},
    activeBucketFilter: null, bucketFilterExclude: false, extraBucketFilters: [],
    activeProjectFilter: null, activeProjectPath: null, projectFilterExclude: false, extraProjectFilters: [],
    pending: {},
  } as any);
  beforeEach(reset);
  afterEach(reset);
  const filter = () => {
    const st = useInboxStore.getState();
    return {
      labels: chipBucketFilters(st).map((t) => `${t.exclude ? "-" : ""}${t.id}`),
      projects: chipProjectFilters(st).map((t) => `${t.exclude ? "-" : ""}${t.id}`),
    };
  };

  it("a plain click replaces the whole filter, both axes, with just that term", () => {
    clickProjectChip("billing", "/x/billing", false, true);
    clickBucketChip(LAUNCH, false, true);
    clickProjectChip("gateway", "/x/gateway");
    expect(filter()).toEqual({ labels: [], projects: ["gateway"] });
    clickBucketChip(OPS);
    expect(filter()).toEqual({ labels: [OPS], projects: [] });
  });

  it("a plain click on the term that is the sole filter clears it; on a term among others it narrows to it", () => {
    clickBucketChip(LAUNCH);
    clickBucketChip(LAUNCH);
    expect(filter()).toEqual({ labels: [], projects: [] });
    clickBucketChip(LAUNCH);
    clickProjectChip("billing", "/x/billing", false, true);
    clickBucketChip(LAUNCH);
    expect(filter()).toEqual({ labels: [LAUNCH], projects: [] });
  });

  it("⇧ adds and removes one term and never clears the other axis", () => {
    clickProjectChip("billing", "/x/billing");
    clickBucketChip(LAUNCH, false, true);
    clickProjectChip(TOP3, null, false, true);
    expect(filter()).toEqual({ labels: [LAUNCH], projects: ["billing", TOP3] });
    clickProjectChip("billing", "/x/billing", false, true);
    expect(filter()).toEqual({ labels: [LAUNCH], projects: [TOP3] });
    clickBucketChip(LAUNCH, false, true);
    expect(filter()).toEqual({ labels: [], projects: [TOP3] });
  });

  it("⌥ excludes as the whole filter; ⇧⌥ adds an exclusion beside the rest, so Not billing + launch is storable", () => {
    clickProjectChip("billing", "/x/billing", true);
    expect(filter()).toEqual({ labels: [], projects: ["-billing"] });
    clickBucketChip(LAUNCH, false, true);
    expect(filter()).toEqual({ labels: [LAUNCH], projects: ["-billing"] });
    expect(useInboxStore.getState().projectFilterExclude).toBe(true);
    expect(useInboxStore.getState().bucketFilterExclude).toBe(false);
    clickBucketChip(OPS, true, true);
    expect(filter()).toEqual({ labels: [LAUNCH, `-${OPS}`], projects: ["-billing"] });
    // ⌥ on the sole exclusion clears it; ⌥ on anything else replaces the filter.
    clickProjectChip("gateway", "/x/gateway", true);
    expect(filter()).toEqual({ labels: [], projects: ["-gateway"] });
    clickProjectChip("gateway", "/x/gateway", true);
    expect(filter()).toEqual({ labels: [], projects: [] });
  });

  it("the phone's single pick still replaces the filter and its clear still clears it", () => {
    const st = useInboxStore.getState();
    st.toggleBucketFilterTerm(LAUNCH, false);
    st.setActiveProjectFilter("docs", "/x/docs");
    expect(filter()).toEqual({ labels: [], projects: ["docs"] });
    st.setActiveBucketFilter(LAUNCH);
    expect(filter()).toEqual({ labels: [LAUNCH], projects: [] });
    st.setActiveBucketFilter(null);
    st.setActiveProjectFilter(null);
    expect(filter()).toEqual({ labels: [], projects: [] });
  });
});

const NO_NESTING = new Map();

describe("the ⇧ preview count", () => {
  const terms: FilterTermRef[] = [
    { axis: "label", id: LAUNCH }, { axis: "label", id: OPS },
    { axis: "project", id: "billing", path: "/x/billing" }, { axis: "project", id: "gateway", path: "/x/gateway" }, { axis: "project", id: "docs", path: "/x/docs" },
    { axis: "project", id: TOP3, path: null }, { axis: "project", id: M1, path: null }, { axis: "project", id: PJ, path: null },
  ];
  const starts: Terms[] = [
    {},
    { projects: [["billing"]] },
    { projects: [["billing", true]], labels: [[LAUNCH]] },
    { projects: [["gateway"], [TOP3]], labels: [[OPS, true]] },
  ];
  const load = (t: Terms) => useInboxStore.setState({ ...stateWith(t), bucketAssignments, buckets: {}, pending: {} } as any);
  afterEach(() => load({}));

  it("equals the list's count after ⇧-clicking that row, from every starting filter", () => {
    for (const start of starts) {
      for (const term of terms) {
        load(start);
        const before = useInboxStore.getState();
        const preview = previewFilterCount(rows, before as any, bucketByConv, NO_NESTING, term);
        if (term.axis === "label") clickBucketChip(term.id, false, true);
        else clickProjectChip(term.id, term.path ?? null, false, true);
        expect({ start, term: term.id, count: countFilterMatches(rows, useInboxStore.getState() as any, bucketByConv, NO_NESTING) })
          .toEqual({ start, term: term.id, count: preview });
      }
    }
  });

  it("a checked row previews the count after removing it; an unchecked one after adding it", () => {
    load({ projects: [["billing"], ["gateway"]] });
    const st = useInboxStore.getState() as any;
    expect(countFilterMatches(rows, st, bucketByConv, NO_NESTING)).toBe(5);
    expect(previewFilterCount(rows, st, bucketByConv, NO_NESTING, { axis: "project", id: "gateway" })).toBe(3);
    expect(previewFilterCount(rows, st, bucketByConv, NO_NESTING, { axis: "project", id: TOP3 })).toBe(2);
    expect(previewFilterCount(rows, st, bucketByConv, NO_NESTING, { axis: "label", id: LAUNCH })).toBe(3);
  });
});
