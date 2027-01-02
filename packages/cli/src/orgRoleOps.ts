// Role operations added with org-staffing.md S32 to S34: `cast role split` and
// `cast role handoff`, and `cast role adopt`, which seats a role on a session
// that already runs, and `cast role rebrief`. Registered from index.ts onto the
// existing role group.
// `cast line` is its own command group (lineCommand.ts).

import type { Command } from "commander";
import type { OrgInitDeps } from "./orgInit.js";
import { readStdinBody } from "./sendBody.js";

export interface RoleOpsDeps extends OrgInitDeps {
  /** @handle, or-N or a raw id to a role id, exiting with a message when it is a person. */
  resolveRoleId: (ref: string, team?: string) => Promise<string>;
}

/** `--into 'handle|Name|ref,ref'`: the handle, the display name and the
 *  projects or plans (project:<ref>, plan:<ref>, or a bare project ref). */
export function parseSplitHalf(raw: string): { handle: string; name: string; refs: string[] } {
  const parts = raw.split("|").map((p) => p.trim());
  if (parts.length !== 3) throw new Error(`--into expects 'handle|Name|ref,ref', not "${raw}"`);
  const [handle, name, refs] = parts;
  if (!/^[a-z0-9-]{2,32}$/.test(handle.replace(/^@/, ""))) throw new Error(`"${handle}" is not a handle (a-z, 0-9 and -, 2 to 32 characters)`);
  if (!name) throw new Error(`--into ${handle}: the role needs a name`);
  const list = refs.split(",").map((r) => r.trim()).filter(Boolean);
  if (!list.length) throw new Error(`--into ${handle}: name at least one project or plan`);
  return { handle: handle.replace(/^@/, ""), name, refs: list };
}

/** The line `cast role adopt` prints for the server's answer. */
export function formatAdoptResult(handle: string, r: { short_id?: string; previous_short_id?: string; already?: boolean }, c: { green: string; dim: string; reset: string }): string {
  const at = `@${handle.replace(/^@/, "")}`;
  if (r.already) return `${c.green}✓${c.reset} ${at} already runs in ${r.short_id}`;
  const retired = r.previous_short_id ? ` ${c.dim}(previous session ${r.previous_short_id} retired; its triggers and queued turns moved)${c.reset}` : "";
  return `${c.green}✓${c.reset} ${at} now runs in ${r.short_id}${retired}`;
}

export function registerOrgRoleOpsCommands(program: Command, deps: RoleOpsDeps): void {
  const role = program.commands.find((c) => c.name() === "role");
  if (!role) throw new Error("Register the role group before its operations");
  const c = { green: "\x1b[32m", dim: "\x1b[2m", yellow: "\x1b[33m", reset: "\x1b[0m" };

  // Split a role into two leads (S34): one gesture, a person's.
  role
    .command("split")
    .description("Split a role into two leads with disjoint areas, both reporting where it did; its knowledge is handed to each (a person's act)")
    .argument("<handle>", "The role to split: @handle or or-N")
    .requiredOption("--into <spec>", "One new role: 'handle|Name|ref,ref' with project:<ref> or plan:<ref> items (bare refs are projects); pass it twice", (v: string, all: string[]) => [...all, v], [] as string[])
    .option("--retire-session", "Retire the original's standing session when the handoff lands (default: keep it running as a plain agent)")
    .option("--team <name|id>", "Team workspace")
    .option("--json", "Machine-readable output")
    .action(async (handle: string, options: any) => {
      let halves: Array<{ handle: string; name: string; refs: string[] }>;
      try {
        if (options.into.length !== 2) throw new Error("A split makes exactly two roles: pass --into twice");
        halves = options.into.map(parseSplitHalf);
      } catch (err) { console.error((err as Error).message); process.exit(1); }
      const role_id = await deps.resolveRoleId(handle, options.team);
      const result = await deps.cliPost("/cli/role/split", { role_id, halves, standing_session: options.retireSession ? "retire" : "keep", from_session: deps.callingSession() });
      if (options.json) { console.log(JSON.stringify(result, null, 2)); return; }
      console.log(`${c.green}✓${c.reset} @${result.original.handle} ${c.dim}(${result.original.short_id})${c.reset} split into:`);
      for (const r of result.roles) {
        const scope = [...(r.scope?.project_ids ?? []).map((id: string) => `project ${id}`), ...(r.scope?.plan_ids ?? []).map((id: string) => `plan ${id}`)];
        console.log(`  @${r.handle} ${c.dim}(${r.short_id})${c.reset} ${r.name}: ${scope.join(", ")}${r.provisioned ? "" : ` ${c.yellow}(no standing session${r.provision_error ? `: ${r.provision_error}` : ""})${c.reset}`}`);
      }
      if (result.handoff) {
        console.log(`  handing over to ${result.handoff.receivers.map((r: any) => `@${r.handle} (${r.lines} line${r.lines === 1 ? "" : "s"})`).join(", ")}; @${result.original.handle} retires when it lands or by ${new Date(result.handoff.deadline).toLocaleString()}`);
      } else if (result.retired) {
        console.log(`  @${result.original.handle} retired now (nothing to hand over)`);
      }
    });

  // Seat a role on a session that already runs: its check trigger and
  // everything else keyed to the seat move there, and the old seat retires as
  // `cast role restart --fresh` retires one. A handoff from the seat does this
  // on its own; this is the same move by hand.
  role
    .command("adopt")
    .description("Make an existing session a role's standing session: the role's triggers, queued turns, running workers and channels move to it and the old standing session retires (as restart --fresh retires it)")
    .argument("<handle>", "The role: @handle or or-N")
    .argument("<session>", "The session to seat: short id, conversation id or session id")
    .option("--team <name|id>", "Team workspace")
    .option("--json", "Machine-readable output")
    .action(async (handle: string, session: string, options: any) => {
      const role_id = await deps.resolveRoleId(handle, options.team);
      const result = await deps.cliPost("/cli/role/adopt", { role_id, session });
      if (options.json) { console.log(JSON.stringify(result, null, 2)); return; }
      console.log(formatAdoptResult(handle, result, c));
    });

  // A role works from the opening it was started with, so a change to that
  // text reaches a running role only when it is sent again. This sends it into
  // the standing session as it stands; the session neither stops nor restarts.
  role
    .command("rebrief")
    .description("Send roles their current standing instructions, so a running role works from the ones that ship now")
    .argument("<handles...>", "The roles: @handle or or-N")
    .option("--team <name|id>", "Team workspace")
    .action(async (handles: string[], options: any) => {
      const ids: string[] = [];
      for (const h of handles) ids.push(await deps.resolveRoleId(h, options.team));
      const tree = await deps.cliPost("/cli/org/tree", deps.workspaceArgs(await deps.writeWorkspace(options.team)));
      for (const id of new Set(ids)) {
        const row = (tree?.roles ?? []).find((r: any) => String(r._id) === id);
        if (!row?.anchor_id) {
          console.error(`@${row?.handle ?? handles[ids.indexOf(id)].replace(/^@/, "")} has no standing session to send them to`);
          process.exitCode = 1;
          continue;
        }
        await deps.cliPost("/cli/anchor/brief", { anchor_id: row.anchor_id });
        console.log(`${c.green}✓${c.reset} sent @${row.handle} its current instructions`);
      }
    });

  // The outgoing role hands over what its lines do not say (S32).
  role
    .command("handoff")
    .description("Hand a receiving role what your lines do not say: the text lands in its brief and wakes it (run inside the outgoing role's session)")
    .argument("<receiver>", "The receiving role: @handle or or-N")
    .argument("[body]", "The handoff text; '-' or no argument reads stdin")
    .option("--from <handle>", "The outgoing role, when run by an admin outside its session")
    .option("--team <name|id>", "Team workspace")
    .option("--json", "Machine-readable output")
    .action(async (receiver: string, body: string | undefined, options: any) => {
      const text = body && body !== "-" ? body : readStdinBody();
      if (!text?.trim()) { console.error("Pass the handoff text as an argument or on stdin."); process.exit(1); }
      const to = await deps.resolveRoleId(receiver, options.team);
      const from_role = options.from ? await deps.resolveRoleId(options.from, options.team) : undefined;
      const result = await deps.cliPost("/cli/role/handoff", { receiver: to, body: text, from_session: deps.callingSession(), ...(from_role ? { from_role } : {}) });
      if (options.json) { console.log(JSON.stringify(result, null, 2)); return; }
      console.log(`${c.green}✓${c.reset} handed ${result.areas.length ? result.areas.join(", ") : "your area"} from @${result.from} to @${result.to} (${result.chars} characters, in its brief; it was woken)`);
      if (result.handoff === "complete") console.log(`  the handoff is complete${result.retired ? "; @" + result.from + " is retired" : ""}`);
      else if (result.handoff === "partial") console.log(`  other receivers still wait on you`);
    });
}
