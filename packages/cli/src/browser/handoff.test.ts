import { describe, expect, test } from "bun:test";
import type { OrgWhere } from "@codecast/shared/contracts/orgWhere";
import { resolveHandoffSession, siteHost } from "./handoff.js";

const CONV_ID = "jx717af9x0k8q2m4n6p8r1t3v5w7y9z1";

function orgWhere(overrides: Partial<OrgWhere>): OrgWhere {
  return {
    workspace: { kind: "team", id: "t1", name: "Acme" },
    session: { short_id: "jx717af", title: "Acme mailbox setup", person: "Ada", lead: null },
    work: { task: { short_id: "ct-4102", title: "Connect mailbox" }, plan: null, project: null },
    seat: { how: "owner", handles: ["eng"] },
    card: { name: "Engineering lead" } as OrgWhere["card"],
    chain: ["Ada"],
    roles: [{ handle: "eng", name: "Engineering lead", reports_to: "Ada", scope: [], whole_workspace: false, seat: true }],
    people: [],
    ...overrides,
  };
}

describe("resolveHandoffSession", () => {
  test("merges org role, title, task, and canonical conversation URL from server", async () => {
    const info = await resolveHandoffSession("claude-uuid-123", {
      webUrl: () => "https://codecast.sh",
      readLocalMap: () => ({}),
      readTitles: () => ({}),
      cwd: () => "/Users/dev/acme-app",
      readWhere: async () => orgWhere({}),
      readSessionRow: async () => ({ conversation_id: CONV_ID, title: "Acme mailbox setup" }),
    });

    expect(info).toEqual({
      title: "Acme mailbox setup",
      shortId: "jx717af",
      role: "Engineering lead",
      roleHandle: "@eng",
      task: "ct-4102",
      url: `https://codecast.sh/conversation/${CONV_ID}`,
    });
  });

  test("handles shared role ownership across multiple handles", async () => {
    const info = await resolveHandoffSession("claude-uuid-shared", {
      webUrl: () => "https://codecast.sh",
      readLocalMap: () => ({}),
      readTitles: () => ({}),
      cwd: () => "/tmp",
      readWhere: async () =>
        orgWhere({
          session: { short_id: "jx717af", title: "Deploy fix", person: "Ada", lead: null },
          work: { task: null, plan: null, project: null },
          seat: { how: "shared", handles: ["eng", "infra"] },
          card: null,
          chain: [],
          roles: [],
        }),
      readSessionRow: async () => ({ conversation_id: CONV_ID, title: "Deploy fix" }),
    });

    expect(info).toEqual({
      title: "Deploy fix",
      shortId: "jx717af",
      roleHandle: "@eng, @infra",
      url: `https://codecast.sh/conversation/${CONV_ID}`,
    });
  });

  test("falls back to /cli/sessions when /cli/org/where returns null (personal workspace)", async () => {
    const info = await resolveHandoffSession("claude-uuid-personal", {
      webUrl: () => "https://local.codecast.sh/",
      readLocalMap: () => ({}),
      readTitles: () => ({}),
      cwd: () => "/tmp",
      readWhere: async () => null,
      readSessionRow: async () => ({ conversation_id: CONV_ID, title: "Personal task" }),
    });

    expect(info).toEqual({
      title: "Personal task",
      shortId: "jx717af",
      url: `https://local.codecast.sh/conversation/${CONV_ID}`,
    });
  });

  test("falls back to local conversation and title caches when server reads fail", async () => {
    const info = await resolveHandoffSession("claude-uuid-offline", {
      webUrl: () => "https://codecast.sh",
      readLocalMap: () => ({ "claude-uuid-offline": CONV_ID }),
      readTitles: () => ({ "claude-uuid-offline": "Offline session" }),
      cwd: () => "/tmp",
      readWhere: async () => {
        throw new Error("network down");
      },
      readSessionRow: async () => {
        throw new Error("network down");
      },
    });

    expect(info).toEqual({
      title: "Offline session",
      shortId: "jx717af",
      url: `https://codecast.sh/conversation/${CONV_ID}`,
    });
  });

  test("never fabricates a broken conversation URL for an unresolved raw agent UUID", async () => {
    const info = await resolveHandoffSession("550e8400-e29b-41d4-a716-446655440000", {
      readLocalMap: () => ({}),
      readTitles: () => ({}),
    });
    expect(info).toBeUndefined();
  });

  test("builds a short-id URL when given a jx short id offline", async () => {
    const info = await resolveHandoffSession("jx717af", {
      webUrl: () => "https://codecast.sh",
      readLocalMap: () => ({}),
      readTitles: () => ({}),
    });
    expect(info).toEqual({
      shortId: "jx717af",
      url: "https://codecast.sh/conversation/jx717af",
    });
  });
});

test("--sign-in reads a site however it is written", () => {
  expect(siteHost("https://www.codecast.sh/inbox?x=1")).toBe("codecast.sh");
  expect(siteHost("Codecast.sh")).toBe("codecast.sh");
  expect(siteHost("not a site")).toBeNull();
});
