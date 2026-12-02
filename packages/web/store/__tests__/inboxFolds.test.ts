import { beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { inboxFoldsOf } from "../inboxFolds";

// Which sections are folded is the person's, not the device's: one synced map
// (clientState.ui.inbox_folds). A phone that showed Done open while the
// desktop had it folded read as a different ordering (2026-12-02).

const reset = (state: Record<string, unknown>) =>
  useInboxStore.setState({ clientState: { ui: {} }, collapsedSections: {}, clientStateInitialized: true, ...state } as any);
const ui = () => useInboxStore.getState().clientState.ui as Record<string, any>;

describe("inboxFoldsOf", () => {
  it("reads the synced map over the one the device kept", () => {
    const state = { clientState: { ui: { inbox_folds: { done: true } } }, collapsedSections: { working: true } };
    expect(inboxFoldsOf(state)).toEqual({ done: true });
  });

  it("falls back to the device's own map, the phone's old heading keys renamed to web's", () => {
    const legacy = { Done: true, "Needs You": true, Dormant: false, shipping: true, bucket_abc: true };
    const folds = inboxFoldsOf({ clientState: { ui: {} }, collapsedSections: legacy });
    expect(folds).toEqual({ done: true, needs_input: true, dormant: false, shipping: true, bucket_abc: true });
    // One ref per source map: a subscriber does not wake on every read.
    expect(inboxFoldsOf({ clientState: { ui: {} }, collapsedSections: legacy })).toBe(folds);
  });

  it("is empty, and the same empty, with nothing folded anywhere", () => {
    expect(inboxFoldsOf({})).toBe(inboxFoldsOf({ clientState: null, collapsedSections: null }));
    expect(inboxFoldsOf({})).toEqual({});
  });
});

describe("toggleCollapsedSection", () => {
  beforeEach(() => reset({}));

  it("writes the fold to the synced preference, stamped, and leaves the device map alone", () => {
    useInboxStore.getState().toggleCollapsedSection("done");
    expect(ui().inbox_folds).toEqual({ done: true });
    expect(typeof ui()["inbox_folds:ts"]).toBe("number");
    expect(useInboxStore.getState().collapsedSections).toEqual({});
    useInboxStore.getState().toggleCollapsedSection("done");
    expect(ui().inbox_folds).toEqual({ done: false });
  });

  it("carries the device's earlier folds into the first synced map", () => {
    reset({ collapsedSections: { Done: true, working: true } });
    useInboxStore.getState().toggleCollapsedSection("dormant");
    expect(ui().inbox_folds).toEqual({ done: true, working: true, dormant: true });
  });

  it("a newer fold from another device replaces this one's", () => {
    useInboxStore.getState().toggleCollapsedSection("working");
    const later = ui()["inbox_folds:ts"] + 1000;
    useInboxStore.getState().syncTable("clientState", { ui: { inbox_folds: { done: true }, "inbox_folds:ts": later } });
    expect(inboxFoldsOf(useInboxStore.getState())).toEqual({ done: true });
  });

  it("an older map from the server does not undo a fold just made here", () => {
    useInboxStore.getState().toggleCollapsedSection("working");
    const earlier = ui()["inbox_folds:ts"] - 1000;
    useInboxStore.getState().syncTable("clientState", { ui: { inbox_folds: { done: true }, "inbox_folds:ts": earlier } });
    expect(inboxFoldsOf(useInboxStore.getState())).toEqual({ working: true });
  });
});

describe("adoptLegacyInboxFolds", () => {
  it("hands the device's folds to the account when the account has none", () => {
    reset({ collapsedSections: { done: true } });
    useInboxStore.getState().adoptLegacyInboxFolds();
    expect(ui().inbox_folds).toEqual({ done: true });
    expect(typeof ui()["inbox_folds:ts"]).toBe("number");
  });

  it("keeps the map another device already wrote", () => {
    reset({ clientState: { ui: { inbox_folds: { working: true }, "inbox_folds:ts": 5 } }, collapsedSections: { done: true } });
    useInboxStore.getState().adoptLegacyInboxFolds();
    expect(ui().inbox_folds).toEqual({ working: true });
    expect(ui()["inbox_folds:ts"]).toBe(5);
  });

  it("writes nothing for a device that folded nothing", () => {
    reset({ collapsedSections: { done: false } });
    useInboxStore.getState().adoptLegacyInboxFolds();
    expect(ui().inbox_folds).toBeUndefined();
  });
});
