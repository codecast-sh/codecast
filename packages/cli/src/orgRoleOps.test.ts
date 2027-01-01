import { describe, expect, test } from "bun:test";
import { Command } from "commander";
import { formatAdoptResult, registerOrgRoleOpsCommands, type RoleOpsDeps } from "./orgRoleOps";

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

describe("cast role rebrief", () => {
  const tree = { roles: [{ _id: "role:@infra:", handle: "infra", anchor_id: "a1" }, { _id: "role:@bugs:", handle: "bugs", anchor_id: "a2" }, { _id: "role:@new:", handle: "new" }] };

  test("sends each named role's session its opening once", async () => {
    const { program, posts } = harness(tree);
    const said = await run(program, ["role", "rebrief", "@infra", "@bugs", "@infra"]);
    expect(posts.filter(([path]) => path === "/cli/anchor/brief")).toEqual([["/cli/anchor/brief", { anchor_id: "a1" }], ["/cli/anchor/brief", { anchor_id: "a2" }]]);
    expect(said).toContain("sent @infra its current instructions");
  });

  test("a role with no session fails by name, and the others are still sent", async () => {
    const { program, posts } = harness(tree);
    const error = console.error;
    const errors: string[] = [];
    console.error = (...a: any[]) => { errors.push(a.join(" ")); };
    try { await run(program, ["role", "rebrief", "@new", "@bugs"]); } finally { console.error = error; }
    expect(errors).toEqual(["@new has no standing session to send them to"]);
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    expect(posts.at(-1)).toEqual(["/cli/anchor/brief", { anchor_id: "a2" }]);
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
