// The gallery's changes (lib/renderGalleryChanges.ts) stand where their names say: one in every run state
// changeLifecycle has a row for, read from a record the way a pill reads it, and each named by the messages.
import { describe, expect, test } from "bun:test";
import { CHANGE_RUN_STATES } from "@codecast/shared/changeLifecycle";
import { codeChangeFacts, codeChangeLifecycle, codeChangeView } from "../changes/record";
import { galleryChangeRecords, GALLERY_CHANGE_KEYS, GALLERY_CHANGES, GALLERY_CHANGES_TEXT, GALLERY_CHANGE_TASKS, type GalleryChangeKey } from "../renderGalleryChanges";

const NOW = 1_790_000_000_000;
const seen = { conversation: "galleryconversation", decision: { id: "gallerydecision1", short: "sd-90001" }, ask: { id: "gallerydecision2", short: "sd-90002" } };
const records = galleryChangeRecords(NOW, "galleryviewer", "user:galleryviewer", seen);
const views = new Map(records.codeChanges.map((row) => [row.short_id, codeChangeView(row, records.codeChangeDetails.find((d) => d._id === row._id))!]));
const view = (key: GalleryChangeKey) => views.get(GALLERY_CHANGES[key])!;
const said = (key: GalleryChangeKey) => {
  const l = codeChangeLifecycle(view(key), { id: "galleryviewer" });
  return l ? `${l.now.stage}: ${l.now.word} ${l.now.tone}` : null;
};

describe("the gallery's changes", () => {
  test("every run state has a change that is in it", () => {
    const states = CHANGE_RUN_STATES.map((s) => [s, codeChangeFacts(view(s), { id: "galleryviewer" }).run?.state]);
    expect(states).toEqual(CHANGE_RUN_STATES.map((s) => [s, s]));
  });

  test("each reads as its row in the table", () => {
    expect(Object.fromEntries(GALLERY_CHANGE_KEYS.map((k) => [k, said(k)]))).toEqual({
      asks: "check: asks you blue",
      cancelled: "check: stopped by Dana muted",
      changes_asked: "check: changes asked orange",
      checking: "check: checking yellow",
      checks_failed: "check: checks failed red",
      conflicts: "land: conflicts orange",
      deploy_failed: "deploy: deploy failed red",
      deploy_held: "deploy: deploy held blue",
      deploy_waiting: "deploy: not live yet muted",
      deployed_unseen: "deploy: on main muted",
      deploying: "deploy: deploying yellow",
      draft: "check: draft muted",
      dropped: "check: dropped dim",
      fixing: "check: fixing orange",
      gate: "land: your call blue",
      handed: "land: with @release muted",
      in_line: "land: in line muted",
      landed: "land: landed green",
      landing: "land: landing yellow",
      landing_unknown: "land: landing unknown dim",
      live: "live: live green",
      machine_died: "check: stopped red",
      main_red: "land: main is red muted",
      needs_review: "check: needs review blue",
      not_started: "work: not started muted",
      nothing_deploys: "land: landed green",
      pass: "check: checking yellow",
      private_run: "check: unknown dim",
      reach_failed: "deploy: deploy failed red",
      reach_going_out: "deploy: deploying yellow",
      reach_live: "live: live green",
      reach_queued: "deploy: deploy queued muted",
      reach_waiting: "deploy: not live yet muted",
      ready: "land: ready to land blue",
      reverted: "land: reverted orange",
      reviewing: "check: reviewing yellow",
      rolled_back: "live: rolled back orange",
      starting: "work: starting yellow",
      stopped: "check: stopped red",
      unread: null,
    });
  });

  test("every one is named by the messages, and every id is the gallery's own", () => {
    for (const key of GALLERY_CHANGE_KEYS) expect(GALLERY_CHANGES_TEXT).toContain(GALLERY_CHANGES[key]);
    expect(GALLERY_CHANGES_TEXT).toContain(GALLERY_CHANGE_TASKS.carrier);
    for (const rows of Object.values(records)) for (const row of rows) expect(row._id.startsWith("gallery")).toBe(true);
  });
});
