import { describe, expect, test } from "bun:test";
import { ENRICH_TRIGGER_FIELDS, planCargoApply } from "../syncLogCargo";

// Pure adapter from raw log cargo to store row fields (sync-log-cargo E6/E7).

describe("planCargoApply — session owners", () => {
  test("an owner write (owners_changed_at), a role change or a parent's release refetches the row's derived owners", () => {
    const existing = { _id: "s1", owners_model: true, owners_changed_at: 1, org_role_id: null, wait_up_at: null };
    expect(planCargoApply("sessions", { patch: { owners_changed_at: 2 } }, existing).refetch).toBe(true);
    expect(planCargoApply("sessions", { patch: { org_role_id: "r" } }, existing).refetch).toBe(true);
    expect(planCargoApply("sessions", { patch: { parent_released_at: 3 } }, existing).refetch).toBe(true);
    // A wait passed up is a raw field the row places by: it lands, no refetch.
    const up = planCargoApply("sessions", { patch: { wait_up_at: 4 } }, existing);
    expect([up.fields.wait_up_at, up.refetch]).toEqual([4, false]);
  });

  test("off the model a role filing or an owner stamp refetches nothing", () => {
    const off = { _id: "s1", org_role_id: null };
    expect(planCargoApply("sessions", { patch: { org_role_id: "r" } }, off).refetch).toBe(false);
    expect(planCargoApply("sessions", { patch: { owners_changed_at: 2 } }, off).refetch).toBe(false);
    expect(planCargoApply("sessions", { patch: { active_task_id: "t" } }, off).refetch).toBe(true);
  });

  test("the owners model's fields land on a model row only, as the list ships them", () => {
    const patch = { needs_input_notified_key: "5:permission_blocked", wait_up_at: 4, wait_up_count: 5, role_started: true };
    expect(planCargoApply("sessions", { patch }, { _id: "s1", owners_model: true }).fields).toEqual(patch);
    expect(planCargoApply("sessions", { patch: { ...patch, title: "t" } }, { _id: "s1" }).fields).toEqual({ title: "t" });
  });
});

describe("planCargoApply — the owner's claude profile", () => {
  // Cargo fans a raw column out to every viewer of the session, so the profile
  // (the owner's machine-local setup) never lands from it. A CHANGE to the
  // owner's own row refetches the viewer-aware row, where only the owner's copy
  // carries the field; presence alone (a coalesced or full cargo re-ships every
  // field it ever carried) refetches nothing.
  const ME = "u-me";
  const mine = { _id: "s1", user_id: ME, title: "t", claude_profile: "go", claude_profile_model: "kimi-k3" };
  const plain = { _id: "s1", user_id: ME, title: "t" };

  test("an unchanged profile re-shipped in coalesced cargo refetches nothing and lands nothing", () => {
    const p = planCargoApply("sessions", { patch: { claude_profile: "go", claude_profile_model: "kimi-k3", title: "t2", inbox_pinned_at: 5 } }, mine, ME);
    expect(p.refetch).toBe(false);
    expect(p.fields).toMatchObject({ title: "t2" });
    expect("claude_profile" in p.fields).toBe(false);
  });

  test("a profile set, switched or cleared on the owner's own row refetches once", () => {
    expect(planCargoApply("sessions", { patch: { claude_profile: "go", claude_profile_model: "kimi-k3" } }, plain, ME).refetch).toBe(true);
    expect(planCargoApply("sessions", { patch: { claude_profile: "other", claude_profile_model: "kimi-k3" } }, mine, ME).refetch).toBe(true);
    expect(planCargoApply("sessions", { patch: { claude_profile: "go", claude_profile_model: "glm" } }, mine, ME).refetch).toBe(true);
    const cleared = planCargoApply("sessions", { unset: ["claude_profile", "claude_profile_model"] }, mine, ME);
    expect(cleared.refetch).toBe(true);
    expect(cleared.fields).toEqual({});
    // Clearing what the row never held changes nothing.
    expect(planCargoApply("sessions", { unset: ["claude_profile"] }, plain, ME).refetch).toBe(false);
  });

  test("a teammate's row never refetches for it, whatever the cargo says", () => {
    const theirs = { _id: "s1", user_id: "u-owner", title: "t" };
    expect(planCargoApply("sessions", { patch: { claude_profile: "go", claude_profile_model: "kimi-k3" } }, theirs, ME).refetch).toBe(false);
    expect(planCargoApply("sessions", { unset: ["claude_profile"] }, theirs, ME).refetch).toBe(false);
    expect(planCargoApply("sessions", { patch: { claude_profile: "go" } }, plain).refetch).toBe(false);
  });

  // The account a session runs on is on a teammate's row too, while its person hides no email.
  test("an account set, switched or cleared refetches the row for its owner and for a teammate alike, and never lands", () => {
    for (const user_id of [ME, "u-owner"]) {
      const none = { _id: "s1", user_id, title: "t", cc_account: null, codex_account: null };
      const held = { ...none, cc_account: "work", codex_account: "codex@example.dev" };
      for (const [cargo, row] of [
        [{ patch: { cc_account: "work" } }, none],
        [{ patch: { cc_account: "second", title: "t2" } }, held],
        [{ patch: { codex_account: "other@example.dev" } }, held],
        [{ unset: ["cc_account"] }, held],
        [{ unset: ["codex_account"] }, held],
      ] as const) {
        const p = planCargoApply("sessions", cargo as any, row, ME);
        expect({ user_id, cargo, refetch: p.refetch }).toEqual({ user_id, cargo, refetch: true });
        expect("cc_account" in p.fields || "codex_account" in p.fields).toBe(false);
      }
      expect(planCargoApply("sessions", { patch: { cc_account: "work", codex_account: "codex@example.dev", title: "t2" } }, held, ME)).toMatchObject({ refetch: false, fields: { title: "t2" } });
      expect(planCargoApply("sessions", { unset: ["cc_account"] }, none, ME).refetch).toBe(false);
    }
  });
});

describe("planCargoApply — tasks/docs/plans/projects", () => {
  test("raw fields land as-is; unset passes through", () => {
    const p = planCargoApply("tasks", { patch: { title: "t", status: "done" }, unset: ["closed_at"] }, { _id: "t1" });
    expect(p.fields).toEqual({ title: "t", status: "done" });
    expect(p.unset).toEqual(["closed_at"]);
    expect(p.refetch).toBe(false);
  });
  test("partial cargo and enrichment triggers request a refetch, fields still apply", () => {
    expect(planCargoApply("tasks", { patch: { title: "x" }, partial: true }, {}).refetch).toBe(true);
    const p = planCargoApply("tasks", { patch: { plan_id: "p9" } }, {});
    expect(p.fields).toEqual({ plan_id: "p9" });
    expect(p.refetch).toBe(true);
    expect(ENRICH_TRIGGER_FIELDS.docs.has("plan_id")).toBe(true);
  });
  test("a trigger field re-shipped with its UNCHANGED value does not refetch (coalesced/full cargo)", () => {
    const existing = { _id: "t1", plan_id: "p9", title: "old" };
    expect(planCargoApply("tasks", { patch: { plan_id: "p9", title: "new" }, full: true }, existing).refetch).toBe(false);
    expect(planCargoApply("tasks", { patch: { plan_id: "p10", title: "new" } }, existing).refetch).toBe(true);
    expect(planCargoApply("tasks", { patch: {}, unset: ["plan_id"] }, existing).refetch).toBe(true);
    expect(planCargoApply("tasks", { patch: {}, unset: ["plan_id"] }, { _id: "t1" }).refetch).toBe(false);
  });
  test("tasks: session_count derives from conversation_ids; last_comment_at (a joined comment) refetches", () => {
    expect(planCargoApply("tasks", { patch: { conversation_ids: ["a", "b"] } }, {}).fields.session_count).toBe(2);
    expect(planCargoApply("tasks", { patch: { updated_at: 5, last_comment_at: 5 } }, {}).refetch).toBe(true);
    expect(planCargoApply("tasks", { patch: { updated_at: 5, title: "t" } }, {}).refetch).toBe(false);
  });
  test("docs: an omitted content change refetches only for plan-mode docs (display_title derives from the body)", () => {
    expect(planCargoApply("docs", { patch: {}, omitted: ["content"] }, { source: "plan_mode" }).refetch).toBe(true);
    expect(planCargoApply("docs", { patch: {}, omitted: ["content"] }, { source: "manual" }).refetch).toBe(false);
  });
  test("docs/plans: team_id derives from workspace (the list channels stamp the effective team)", () => {
    expect(planCargoApply("docs", { patch: { workspace: "team:T" } }, {}).fields.team_id).toBe("T");
    const personal = planCargoApply("plans", { patch: { workspace: "user:u1" } }, {});
    expect(personal.fields.team_id).toBeUndefined();
    expect(personal.unset).toContain("team_id");
  });
});

describe("planCargoApply — sessions adapter", () => {
  test("fact fields are never written (the liveness overlay is the single writer)", () => {
    const p = planCargoApply("sessions", { patch: { title: "t", updated_at: 9, message_count: 3, agent_status: "working" } }, { updated_at: 1 });
    expect(p.fields).toEqual({ title: "t" });
  });
  test("renames and null normalization", () => {
    const p = planCargoApply("sessions", {
      patch: { has_pending_messages: true, unresolved_comment_count: 2, last_message_preview: "hi", loop_state: { status: "stopped" } },
      unset: ["subtitle"],
    }, {});
    expect(p.fields).toMatchObject({ has_pending: true, open_comment_threads: 2, last_user_message: "hi", loop_state: null, subtitle: null });
    expect(p.unset).toEqual([]); // sessions null instead of delete
  });
  test("derived twins recompute from the merged row with the shared helpers", () => {
    const existing = { updated_at: 100, inbox_rest: "dormant", inbox_rest_at: null };
    let p = planCargoApply("sessions", { patch: { inbox_pinned_at: 5 } }, existing);
    expect(p.fields.is_pinned).toBe(true);
    p = planCargoApply("sessions", { patch: { inbox_pinned_at: null } }, existing);
    expect(p.fields.is_pinned).toBe(false);
    p = planCargoApply("sessions", { patch: { inbox_rest_at: 200 } }, existing);
    expect(p.fields.user_rest).toBe("dormant"); // 200 >= updated_at 100
    p = planCargoApply("sessions", { patch: { inbox_rest_at: 50 } }, existing);
    expect(p.fields.user_rest).toBe(null);
    p = planCargoApply("sessions", { patch: { settle_verdict: "done", settle_verdict_at: 150 } }, existing);
    expect(p.fields.settle_verdict).toBe("done");
    p = planCargoApply("sessions", { patch: { settle_verdict: "done", settle_verdict_at: 50 } }, existing);
    expect(p.fields.settle_verdict).toBeNull();
    p = planCargoApply("sessions", { patch: { inbox_deferred_at: 150 } }, existing);
    expect(p.fields.is_deferred).toBe(true);
  });
  // ct-56050: a raw column the base feeders never write rode in on cargo and
  // the next list or byIds push removed it, so the row flapped.
  test("only the inbox row's fields land; other raw columns are dropped, twins still derive", () => {
    const p = planCargoApply("sessions", {
      patch: { title: "t", title_gen_scheduled_at: 9, persistent: true, short_id: "jx7abcd", title_is_custom: true, pending_kill_generation: 1, settle_verdict: "done", settle_verdict_at: 150, inbox_deferred_at: 150 },
      unset: ["last_message_role", "subtitle"],
    }, { updated_at: 100 });
    expect(p.fields).toEqual({ title: "t", subtitle: null, settle_verdict: "done", settle_verdict_at: 150, settle_ask: null, inbox_deferred_at: 150, is_deferred: true });
  });
  test("a status that byIds would omit forces the refetch that prunes it", () => {
    expect(planCargoApply("sessions", { patch: { status: "deleted" } }, {}).refetch).toBe(true);
    expect(planCargoApply("sessions", { patch: { status: "active" } }, {}).refetch).toBe(false);
    expect(planCargoApply("sessions", { patch: { status: "completed" } }, {}).refetch).toBe(false);
    expect(planCargoApply("sessions", { patch: { title: "x" } }, {}).refetch).toBe(false);
  });
});

