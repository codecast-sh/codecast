import { beforeEach, describe, expect, it } from "bun:test";
import { convexToJson } from "convex/values";
import { useInboxStore } from "../inboxStore";
import { inboxFoldsOf, toggledInboxFolds } from "../inboxFolds";

// Which sections are folded is the person's, not the device's: one synced list
// of folded section keys (clientState.ui.inbox_folds). A phone that showed Done
// open while the desktop had it folded read as a different ordering
// (2026-12-02).

const reset = (state: Record<string, unknown>) =>
  useInboxStore.setState({ clientState: { ui: {} }, collapsedSections: {}, clientStateInitialized: true, ...state } as any);
const ui = () => useInboxStore.getState().clientState.ui as Record<string, any>;

describe("inboxFoldsOf", () => {
  it("reads the synced list over the map the device kept", () => {
    const state = { clientState: { ui: { inbox_folds: ["done"] } }, collapsedSections: { working: true } };
    expect(inboxFoldsOf(state)).toEqual({ done: true });
  });

  it("an empty synced list means nothing is folded, whatever the device kept", () => {
    expect(inboxFoldsOf({ clientState: { ui: { inbox_folds: [] } }, collapsedSections: { working: true } })).toEqual({});
  });

  it("falls back to the device's own map, the phone's old heading keys renamed to web's", () => {
    const legacy = { Done: true, "Needs You": true, Dormant: false, shipping: true, bucket_abc: true };
    const folds = inboxFoldsOf({ clientState: { ui: {} }, collapsedSections: legacy });
    expect(folds).toEqual({ done: true, needs_input: true, shipping: true, bucket_abc: true });
    // One ref per source map: a subscriber does not wake on every read.
    expect(inboxFoldsOf({ clientState: { ui: {} }, collapsedSections: legacy })).toBe(folds);
  });

  it("is empty, and the same empty, with nothing folded anywhere", () => {
    expect(inboxFoldsOf({})).toBe(inboxFoldsOf({ clientState: null, collapsedSections: null }));
    expect(inboxFoldsOf({})).toEqual({});
  });

  it("hands back the same object for an equal list in a new array (a server echo)", () => {
    const folds = inboxFoldsOf({ clientState: { ui: { inbox_folds: ["done", "working"] } } });
    expect(inboxFoldsOf({ clientState: { ui: { inbox_folds: ["done", "working"] } } })).toBe(folds);
    expect(inboxFoldsOf({ clientState: { ui: { inbox_folds: ["done"] } } })).not.toBe(folds);
  });
});

describe("toggleCollapsedSection", () => {
  beforeEach(() => reset({}));

  it("writes the fold to the synced preference, stamped, and leaves the device map alone", () => {
    useInboxStore.getState().toggleCollapsedSection("done");
    expect(ui().inbox_folds).toEqual(["done"]);
    expect(typeof ui()["inbox_folds:ts"]).toBe("number");
    expect(useInboxStore.getState().collapsedSections).toEqual({});
  });

  it("opening a section takes its key out, so the list holds only what is folded", () => {
    useInboxStore.getState().toggleCollapsedSection("done");
    useInboxStore.getState().toggleCollapsedSection("working");
    useInboxStore.getState().toggleCollapsedSection("done");
    expect(ui().inbox_folds).toEqual(["working"]);
    useInboxStore.getState().toggleCollapsedSection("working");
    expect(ui().inbox_folds).toEqual([]);
  });

  // A section's key can carry a folder or label name (`bucketproj_<folder>`).
  // The server refuses a field name that is not plain ASCII, and a refused
  // write parks every preference write behind it, so a name is only ever a
  // value in what is sent.
  it("sends a section named in another script as a value the server accepts", () => {
    reset({ collapsedSections: { "planproj_Résumé": true } });
    useInboxStore.getState().toggleCollapsedSection("bucketproj_日本語");
    expect(ui().inbox_folds).toEqual(["planproj_Résumé", "bucketproj_日本語"]);
    expect(() => convexToJson({ ui: { inbox_folds: ui().inbox_folds } })).not.toThrow();
    // The shape this replaced: the same names as field names.
    expect(() => convexToJson({ ui: { inbox_folds: { "bucketproj_日本語": true } } })).toThrow();
  });

  it("carries the device's earlier folds into the first synced list", () => {
    reset({ collapsedSections: { Done: true, working: true, new: false } });
    useInboxStore.getState().toggleCollapsedSection("dormant");
    expect(ui().inbox_folds).toEqual(["done", "working", "dormant"]);
  });

  it("a newer fold from another device replaces this one's", () => {
    useInboxStore.getState().toggleCollapsedSection("working");
    const later = ui()["inbox_folds:ts"] + 1000;
    useInboxStore.getState().syncTable("clientState", { ui: { inbox_folds: ["done"], "inbox_folds:ts": later } });
    expect(inboxFoldsOf(useInboxStore.getState())).toEqual({ done: true });
  });

  it("an older list from the server does not undo a fold just made here", () => {
    useInboxStore.getState().toggleCollapsedSection("working");
    const earlier = ui()["inbox_folds:ts"] - 1000;
    useInboxStore.getState().syncTable("clientState", { ui: { inbox_folds: ["done"], "inbox_folds:ts": earlier } });
    expect(inboxFoldsOf(useInboxStore.getState())).toEqual({ working: true });
  });
});

describe("adoptLegacyInboxFolds", () => {
  it("hands the device's folds to the account when the account has none", () => {
    reset({ collapsedSections: { done: true, working: false } });
    useInboxStore.getState().adoptLegacyInboxFolds();
    expect(ui().inbox_folds).toEqual(["done"]);
    expect(typeof ui()["inbox_folds:ts"]).toBe("number");
  });

  it("keeps the list another device already wrote, an empty one included", () => {
    reset({ clientState: { ui: { inbox_folds: ["working"], "inbox_folds:ts": 5 } }, collapsedSections: { done: true } });
    useInboxStore.getState().adoptLegacyInboxFolds();
    expect(ui().inbox_folds).toEqual(["working"]);
    expect(ui()["inbox_folds:ts"]).toBe(5);
    reset({ clientState: { ui: { inbox_folds: [], "inbox_folds:ts": 5 } }, collapsedSections: { done: true } });
    useInboxStore.getState().adoptLegacyInboxFolds();
    expect(ui().inbox_folds).toEqual([]);
  });

  it("writes nothing for a device that folded nothing", () => {
    reset({ collapsedSections: { done: false } });
    useInboxStore.getState().adoptLegacyInboxFolds();
    expect(ui().inbox_folds).toBeUndefined();
  });
});

describe("toggledInboxFolds", () => {
  it("does not change the list it read", () => {
    const state = { clientState: { ui: { inbox_folds: ["done"] } } };
    expect(toggledInboxFolds(state, "working")).toEqual(["done", "working"]);
    expect(state.clientState.ui.inbox_folds).toEqual(["done"]);
  });
});
