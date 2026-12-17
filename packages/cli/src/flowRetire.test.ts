// `cast flow retire` and `cast flow restore <flow>` (ct-112198): a team takes a library flow of its own or a built-in
// template out of its library. Retired flows leave `cast flow ls` and session start's <flows> line, a flow another live
// flow composes refuses (naming them), and restore brings one back. Against a fake server that keeps the team's list.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Command } from "commander";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerFlowCommands, type FlowDeps } from "./flowCommand";
import { registerFlowVersionCommands } from "./flowVersionsCommand";
import { registerFlowRetireCommand } from "./flowRetire";
import { flowsLine } from "./stableContext";

const tmp: string[] = [];
const mkdtemp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flow-retire-"))); tmp.push(d); return d; };
const savedCache = process.env.CODECAST_FLOWS_CACHE;
beforeEach(() => { process.env.CODECAST_FLOWS_CACHE = mkdtemp(); });
afterEach(() => {
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  if (savedCache === undefined) delete process.env.CODECAST_FLOWS_CACHE;
  else process.env.CODECAST_FLOWS_CACHE = savedCache;
});

function repo(): string {
  const root = mkdtemp();
  spawnSync("git", ["-C", root, "init", "-q", "-b", "main"]);
  return root;
}

const row = (slug: string, source: string) => ({
  _id: `k57${slug.replace(/-/g, "")}`, slug, name: slug.replace(/-/g, "_"), workspace: "team:union", by: "Ana", mine: false, origin: null, source,
  nodes: [{ id: "start" }, { id: "review", prompt: "Read the change." }, { id: "exit" }],
});
const LINE = (slug: string, extra = "") => `digraph ${slug.replace(/-/g, "_")} {
  graph [kind="line", label="${slug}"${extra}]
  start [shape=Mdiamond]
  review [label="Review", prompt="Read the change."]
  exit [shape=Msquare]
  start -> review -> exit
}
`;
// The team's library: agentwatch, a variant of it, and a segment that composes the built-in intent and decide.
const TEAM_ROWS = [
  row("agentwatch", LINE("agentwatch")),
  row("agentwatch-system", LINE("agentwatch-system", ', extends="agentwatch.cast"')),
  row("land", `digraph land {
  graph [kind="segment", label="Land", takes="task,branch"]
  start [shape=Mdiamond]
  intent [flow="intent"]
  decide [flow="decide"]
  exit [shape=Msquare]
  start -> intent -> decide -> exit
}
`),
];

/** A team "union" whose library holds TEAM_ROWS, with the retired list the server keeps. */
function team(admin = true) {
  const retired = new Set<string>();
  const posted: Array<{ slugs: string[]; retired: boolean }> = [];
  const cliPost = async (route: string, body: Record<string, any>) => {
    if (route === "/cli/workflows/pool") return { flows: TEAM_ROWS, default_flow: "change", retired_flows: [...retired].sort() };
    if (route === "/cli/flow/live/show") return [];
    if (route === "/cli/flows/retire") {
      posted.push({ slugs: body.slugs, retired: body.retired });
      if (!admin) return { error: "Only a team admin retires or restores the team's flows" };
      const changed = body.slugs.filter((s: string) => retired.has(s) !== body.retired);
      for (const s of changed) if (body.retired) retired.add(s); else retired.delete(s);
      return { team: "Union", changed, unchanged: body.slugs.filter((s: string) => !changed.includes(s)), retired_flows: [...retired].sort() };
    }
    throw new Error(`not asked: ${route}`);
  };
  return { retired, posted, cliPost };
}

async function cast(cwd: string, server: ReturnType<typeof team>, args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const deps: FlowDeps = {
    cliPost: server.cliPost,
    callingSession: () => undefined,
    subjectSession: async () => undefined,
    realCwd: () => cwd,
    readWorkspace: async () => ({ kind: "team", teamId: "union", name: "Union" }),
    directoryWorkspace: async () => ({ ws: { kind: "team", teamId: "union", name: "Union" }, ownsDefault: true, personal: false }),
    writeWorkspace: async () => ({ kind: "team", teamId: "union" }),
    requireFlows: async () => {},
  };
  const program = new Command().exitOverride();
  const flow = registerFlowCommands(program, deps);
  registerFlowVersionCommands(flow, deps);
  registerFlowRetireCommand(flow, deps);
  const [log, error, exit] = [console.log, console.error, process.exit];
  console.log = (...a: unknown[]) => void out.push(a.join(" "));
  console.error = (...a: unknown[]) => void err.push(a.join(" "));
  let code = null as number | null;
  process.exit = ((c?: number) => { code = c ?? 0; throw new Error("exit"); }) as typeof process.exit;
  try {
    await program.parseAsync(["node", "cast", "flow", ...args]).catch((e: Error) => { if (code === null) throw e; });
  } finally {
    console.log = log;
    console.error = error;
    process.exit = exit;
  }
  const plain = (lines: string[]) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  return { out: plain(out), err: plain(err), code };
}

const listed = async (cwd: string, server: ReturnType<typeof team>) => {
  const r = await cast(cwd, server, ["ls", "--json"]);
  return (JSON.parse(r.out).library as Array<{ slug: string }>).map((f) => f.slug);
};

describe("cast flow retire", () => {
  test("a team library flow and a built-in leave cast flow ls together with what extends them; restore brings one back", async () => {
    const cwd = repo();
    const server = team();
    expect(await listed(cwd, server)).toEqual(expect.arrayContaining(["agentwatch", "agentwatch-system", "prototype", "line", "climb"]));

    const r = await cast(cwd, server, ["retire", "agentwatch-system", "agentwatch", "prototype", "line"]);
    expect(r.code).toBeNull();
    expect(r.out).toContain("Retired from Union's library: agentwatch-system, agentwatch, prototype, line");
    const after = await listed(cwd, server);
    for (const gone of ["agentwatch", "agentwatch-system", "prototype", "line"]) expect(after).not.toContain(gone);
    expect(after).toEqual(expect.arrayContaining(["climb", "change", "land"]));

    // Retiring one again is no error.
    expect((await cast(cwd, server, ["retire", "line"])).out).toContain("Already retired: line");

    const back = await cast(cwd, server, ["restore", "agentwatch"]);
    expect(back.out).toContain("agentwatch  back in Union's library");
    expect(await listed(cwd, server)).toContain("agentwatch");
    // Restoring a flow that is not retired, with no version, says what restore takes instead.
    const not = await cast(cwd, server, ["restore", "climb"]);
    expect([not.code, not.err]).toEqual([1, "climb is not retired in Union: name a version to restore (cast flow versions climb)"]);
  });

  test("a flow another live flow composes is refused, naming them, and nothing is retired", async () => {
    const cwd = repo();
    const server = team();
    const variant = await cast(cwd, server, ["retire", "agentwatch"]);
    expect([variant.code, variant.err]).toEqual([1, "✗ Nothing retired: agentwatch-system composes agentwatch. Retire it in the same command, or keep it."]);
    // A team segment that runs built-in segments, and the built-in change that runs check and deploy.
    const segs = await cast(cwd, server, ["retire", "intent", "decide", "check"]);
    expect(segs.code).toBe(1);
    expect(segs.err).toContain("land composes intent, decide");
    expect(segs.err).toContain("change composes decide, check");
    expect(server.posted).toEqual([]);
    expect(server.retired.size).toBe(0);
  });

  test("an unknown flow is refused, and the server's refusal (not an admin) is said", async () => {
    const cwd = repo();
    const unknown = await cast(cwd, team(), ["retire", "nope"]);
    expect([unknown.code, unknown.err]).toEqual([1, "No flow nope that you can see. Find it with: cast flow ls"]);
    const member = await cast(cwd, team(false), ["retire", "climb"]);
    expect([member.code, member.err]).toEqual([1, "✗ Only a team admin retires or restores the team's flows"]);
  });

  test("session start's <flows> line leaves retired segments out", async () => {
    const cwd = repo();
    const segments = (line: string) => /the segments ([^.]*) each run/.exec(line)?.[1].split(", ") ?? [];
    expect(segments(await flowsLine(cwd, [], "change", false, []))).toEqual(expect.arrayContaining(["check", "review", "judge"]));
    const line = await flowsLine(cwd, [], "change", false, ["review", "judge"]);
    expect(line).toContain("the default is change");
    expect(segments(line)).toEqual(expect.arrayContaining(["check", "eval"]));
    for (const gone of ["review", "judge"]) expect(segments(line)).not.toContain(gone);
  });
});
