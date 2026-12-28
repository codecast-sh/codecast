import { describe, expect, test } from "bun:test";
import { Command } from "commander";
import { formatAdoptResult, formatRetireResult, registerOrgRoleOpsCommands, type RoleOpsDeps } from "./orgRoleOps";

// `cast role adopt <handle> <session>` (ct-104725): seats a role on a session
// that already runs. The server does the move (orgRoles.adopt); the command
// resolves the role, posts the session ref as given, and says what happened.

const plain = { green: "", dim: "", reset: "" };

function harness(answer: any) {
  const posts: Array<[string, any]> = [];
  const deps: RoleOpsDeps = {
    cliPost: async (path: string, body: any) => { posts.push([path, structuredClone(body)]); return answer; },
    readWorkspace: async () => ({ kind: "team" as const, team_id: "teams_a" }),
    writeWorkspace: async () => ({ kind: "team" as const, team_id: "teams_a" }),
    workspaceArgs: () => ({ team_id: "teams_a" }),
    workspaceLabel: () => "Acme",
    webUrl: () => "https://codecast.sh/",
    callingSession: () => undefined,
    realCwd: () => "/repo",
    resolveRoleId: async (ref: string, team?: string) => `role:${ref}:${team ?? ""}`,
  };
  const program = new Command();
  program.exitOverride();
  program.command("role");
  registerOrgRoleOpsCommands(program, deps);
  return { program, posts };
}

async function run(program: Command, argv: string[]): Promise<string> {
  const log = console.log;
  let said = "";
  console.log = (...a: any[]) => { said += a.join(" ") + "\n"; };
  try { await program.parseAsync(["node", "cast", ...argv]); } finally { console.log = log; }
  return said;
}

describe("cast role adopt", () => {
  test("posts the resolved role and the session ref, and names the retired seat", async () => {
    const { program, posts } = harness({ role_id: "r1", conversation_id: "c2", short_id: "jx7new1", adopted: true, previous_short_id: "jx7old1" });
    const said = await run(program, ["role", "adopt", "@infra", "jx7new1", "--team", "acme"]);
    expect(posts).toEqual([["/cli/role/adopt", { role_id: "role:@infra:acme", session: "jx7new1" }]]);
    expect(said).toContain("@infra now runs in jx7new1");
    expect(said).toContain("previous session jx7old1 retired");
  });

  test("--json prints the server's answer", async () => {
    const answer = { role_id: "r1", conversation_id: "c2", short_id: "jx7new1", already: true };
    const { program } = harness(answer);
    expect(JSON.parse(await run(program, ["role", "adopt", "infra", "jx7new1", "--json"]))).toEqual(answer);
  });
});

describe("formatAdoptResult", () => {
  test("a repeat on the seat it already has says so", () => {
    expect(formatAdoptResult("@infra", { short_id: "jx7new1", already: true }, plain)).toBe("✓ @infra already runs in jx7new1");
  });
  test("a role that had no seat names only the new one", () => {
    expect(formatAdoptResult("infra", { short_id: "jx7new1" }, plain)).toBe("✓ @infra now runs in jx7new1");
  });
});

describe("formatRetireResult", () => {
  const plain = { green: "", dim: "", reset: "", yellow: "" };

  test("a retire that waits for a handoff says so, to whom and until when, and never says retired", () => {
    const deadline = Date.UTC(2026, 11, 29, 2, 5);
    const said = formatRetireResult("@release", { deferred: true, cleared: 0, standing_session: "kept", handoff: { deadline, receivers: [{ handle: "agent-quality" }, { handle: "ops", done_at: 1 }], retire: { standing_session: "retire" } } }, plain);
    expect(said).toBe(`@release is not retired yet: it retires once it has handed over to @agent-quality, or by ${new Date(deadline).toLocaleString()}; its standing session retires with it`);
  });

  test("a retire that ran says what happened to its sessions", () => {
    expect(formatRetireResult("@release", { cleared: 10, still_releasing: true, standing_session: "retired" }, plain))
      .toBe("✓ retired @release (10 sessions back under their owners so far, the rest are following; the standing session was retired)");
    expect(formatRetireResult("@release", { cleared: 1, standing_session: "none" }, plain))
      .toBe("✓ retired @release (1 session back under their owners)");
  });
});
