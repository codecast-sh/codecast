// What codecast writes into a GitHub status (the `approval` context) names a person by a name they chose or a GitHub login,
// and never by an address or any part of one: not for a person who hides theirs, and not for one who hides nothing, whose
// name main built from the part before the @. Every place that names a person for the status is read here.
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { decide, settle } from "./changeApprovals";
import { installation, REPO, useMockedGitHub } from "./changeApprovals.testkit";
import { cardPeople } from "./lib/changeApprovalCards";

useMockedGitHub();

const SQUASH = "5".repeat(40);
const CARRIED = "6".repeat(40);
const JUDGED = "outreach/line/change/land.cast";
const ADDRESS = "mia.cole@acme.dev";
const kinds: Array<[string, Record<string, unknown>, string]> = [
  ["a name", { name: "Mia Cole" }, "Mia Cole"],
  ["only a GitHub login", { github_username: "miacole" }, "miacole"],
  ["only an address", {}, "a person"],
  ["an address as their name", { name: ADDRESS }, "a person"],
];
const holdsAddress = (text: string) => /mia\.cole|acme\.dev|@/i.test(text.replace("Mia Cole", ""));

describe("the names in a GitHub status", () => {
  for (const hidden of [false, true]) {
    for (const [label, person, expected] of kinds) {
      const who = { _id: "u_p", email: ADDRESS, ...person, ...(hidden ? { hide_email: true } : {}) };
      const tag = `${label}, ${hidden ? "hidden" : "not hidden"}`;

      test(`a press names them: ${tag}`, async () => {
        const users = [who, { _id: "host", name: "Host" }];
        const press = { _id: "p1", repository: REPO, workflow_run_id: "run1", source: "ship_press", files: [JUDGED], user_id: "u_p", created_at: 1 };
        const run = {
          _id: "run1", user_id: "host", team_id: "team1", status: "running", created_at: 1, task_id: "t1", primary_conversation_id: "c_log",
          landing: { repository: REPO, first_sha: SQUASH, sha: CARRIED, at: 2 }, pressed_approval_id: "p1", station_rebases: [{ from: SQUASH, to: CARRIED, at: 2, attempt: 1 }],
          node_statuses: [{ node_id: "review", status: "completed", session_id: "rev", started_at: 2 }], review_verdict: { node_id: "review", verdict: "ship", head_sha: CARRIED, mechanism: false, at: 3, attempt: 1 },
        };
        const db = makeFakeDb(structuredClone({
          github_app_installations: [installation], pull_requests: [], change_approvals: [press], users, team_memberships: users.map((u, i) => ({ _id: `m${i}`, team_id: "team1", user_id: u._id })),
          conversations: [{ _id: "c_log", session_id: "wf-run1", user_id: "host", title: "Change" }], anchors: [], session_decisions: [], decision_inbox: [], task_comments: [], pending_messages: [], counters: [],
          tasks: [{ _id: "t1", title: "Edit land", user_id: "host" }], workflow_runs: [run],
        }));
        const ctx = { db, scheduler: { runAfter: async () => {} } };
        const people = { title: "Edit land", area_owner: { user_id: "u_ashot", name: "Ashot" }, engineers: [] };
        const out: any = await (settle as any)._handler(ctx, { repository: REPO, run_id: "run1", head_sha: CARRIED, judged: [JUDGED], key: "k1", whole_key: "w1", first_key: "k1", people });
        expect(out).toMatchObject({ state: "success", description: `approved by ${expected} (Ship press)` });
        expect(holdsAddress(out.description)).toBe(false);
      });

      test(`a card asks them: ${tag}`, async () => {
        const db = makeFakeDb(structuredClone({ users: [who], team_memberships: [{ _id: "m0", team_id: "team1", user_id: "u_p", role: "admin", joined_at: 1 }] }));
        const people = await cardPeople({ db }, { teamId: "team1" as any, run: null, camAsked: false, author: {}, engineers: [], engineerYes: null, area_owner: { user_id: "u_p", name: "x" } });
        for (const reason of Object.keys(people) as Array<keyof typeof people>) {
          const named = people[reason];
          expect(holdsAddress(named.name)).toBe(false);
          if (named.user_id) expect(named.name).toBe(expected);
          const verdict = decide({ opted: true, unreadable: "x", held: "sd-1", needs: { review: named.name } } as any);
          expect(holdsAddress(verdict?.description ?? "")).toBe(false);
        }
      });
    }
  }
});
