import { describe, expect, test } from "bun:test";
import { AUDIT_KINDS, auditKindsHelp, auditLine } from "./auditView.js";

const ALEX = "kd75bs3q5x39xnc7bsjv6wz8wd7z9zy7";
const ADRIAN = "kd71svn5gjx97xc83dd9pb3v5h83mmzs";
const SESSION = "jx7870a2qb8szph1w2q9gscna98k2h2f";
const AGENT = "jx7acak0000000000000000000000000";
const TOKEN = "kh7token000000000000000000000000";
const labels = { [ALEX]: "Alexander Green", [ADRIAN]: "Adrian", [SESSION]: "jx7870a", [AGENT]: "jx7acak", [TOKEN]: "studio" };

describe("cast audit lines", () => {
  test("an owners change names who acted, through what, and the owners before and after", () => {
    const line = auditLine({
      kind: "session_owners_changed",
      created_at: 1,
      actor_user_id: ALEX,
      actor_conversation_id: AGENT,
      actor_token_id: TOKEN,
      conversation_id: SESSION,
      target_user_id: ADRIAN,
      detail: { before: { people: [], implicit: ALEX }, after: { people: [ADRIAN] }, via: "cli:own" },
      labels,
    }, { when: () => "2m ago" });
    expect(line).toBe("2m ago  session_owners_changed  by Alexander Green (from session jx7acak, token studio)  session jx7870a  owners Alexander Green (starter) → Adrian  via cli:own");
  });

  test("a role and a parent read by name", () => {
    const line = auditLine({
      kind: "session_owners_changed",
      created_at: 1,
      actor_user_id: ALEX,
      conversation_id: SESSION,
      detail: { before: { people: [ALEX], role: "role1" }, after: { people: [ALEX], parent: AGENT }, via: "app:owners" },
      labels: { ...labels, role1: "@eng" },
    }, { when: () => "now" });
    expect(line).toContain("owners Alexander Green, role @eng → Alexander Green, parent session jx7acak");
    expect(line).toContain("by Alexander Green  session jx7870a");
  });

  test("a wait passed up says who answers it now", () => {
    const line = auditLine({
      kind: "session_wait_passed_up",
      created_at: 1,
      actor_user_id: ALEX,
      actor_conversation_id: AGENT,
      conversation_id: SESSION,
      detail: { before: { answered_by: { kind: "session", id: AGENT } }, after: { answered_by: "people" }, via: "cli:pass_up" },
      labels,
    }, { when: () => "now" });
    expect(line).toContain("answered by session jx7acak → its people");
  });

  test("an older kind keeps its detail as data, and a row without labels still prints", () => {
    const line = auditLine({ kind: "team_member_added", created_at: 1, actor_user_id: ALEX, team_id: "team1", detail: { after: { role: "admin" } } }, { when: () => "now" });
    expect(line).toBe(`now  team_member_added  by ${ALEX.slice(0, 8)}  team team1  {"role":"admin"}`);
  });

  test("in a terminal the time is dim and the kind cyan, as the old printer drew them", () => {
    const line = auditLine({ kind: "team_member_added", created_at: 1, actor_user_id: ALEX, labels }, { when: () => "now", paint: { dim: "<d>", cyan: "<c>", reset: "</>" } });
    expect(line.startsWith("<d>now</>  <c>team_member_added</>  by Alexander Green")).toBe(true);
  });

  test("--help names every kind, the owner changes among them", () => {
    expect(AUDIT_KINDS).toContain("session_owners_changed");
    expect(AUDIT_KINDS).toContain("session_wait_passed_up");
    const help = auditKindsHelp();
    for (const k of AUDIT_KINDS) expect(help).toContain(k);
  });
});
