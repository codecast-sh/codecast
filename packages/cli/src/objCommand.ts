// `cast obj`: objects of the kinds mods declare (bug-14, inc-3), for agents.
// A kind is a mod's manifest entry (shared/contracts/mods.ts ModObjectKind);
// these verbs work every kind the same way, so a new kind needs no CLI code.

import { Option, type Command } from "commander";
import { apiPost, type PublishDeps } from "./castApi.js";
import { commandGroup } from "./commandGroupLookup.js";
import { OBJECT_SHORT_ID_RE, objectStatusIsDone, type ModObjectKind } from "@codecast/shared/contracts/mods";
import { webBaseUrl } from "./config/readLocalConfig.js";
import type { Workspace } from "./resolveWorkspace.js";
import type { WriteDeps } from "./writeWorkspace.js";

function fail(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function kinds(deps: PublishDeps): Promise<(ModObjectKind & { mod: string })[]> {
  const res = await apiPost(deps, "/cli/objects/kinds", {}, { read: true });
  return res.kinds ?? [];
}

async function kindOrFail(deps: PublishDeps, prefix: string) {
  const all = await kinds(deps);
  const kind = all.find((k) => k.prefix === prefix);
  if (!kind) fail(all.length ? `no kind "${prefix}"; yours: ${all.map((k) => k.prefix).join(", ")}` : `no kind "${prefix}": no mod you can see declares objects (a manifest's "objects" list)`);
  return kind;
}

/** `--set name=value` pairs, typed by the kind's fields. */
function parseSets(kind: ModObjectKind, sets: string[] | undefined): Record<string, unknown> | undefined {
  if (!sets?.length) return undefined;
  const out: Record<string, unknown> = {};
  for (const pair of sets) {
    const eq = pair.indexOf("=");
    if (eq < 1) fail(`--set takes name=value, got "${pair}"`);
    const name = pair.slice(0, eq);
    const raw = pair.slice(eq + 1);
    const f = kind.fields?.[name];
    if (!f) fail(`${kind.title} has no field "${name}"${kind.fields ? ` (fields: ${Object.keys(kind.fields).join(", ")})` : ""}`);
    if (raw !== "" && f.options?.length && !f.options.includes(raw)) fail(`${name} must be one of ${f.options.join("|")}, got "${raw}"`);
    if (raw !== "" && f.type === "number" && !Number.isFinite(Number(raw))) fail(`${name} takes a number, got "${raw}"`);
    out[name] = raw === "" ? null : f.type === "number" ? Number(raw) : f.type === "bool" ? /^(true|yes|1|on)$/i.test(raw) : raw;
  }
  return out;
}

/** A status the kind declares, or a failure that lists the ones it has. */
function checkStatus(kind: ModObjectKind, status: string | undefined): void {
  if (status === undefined) return;
  if (!kind.statuses?.length) fail(`${kind.title} has no statuses`);
  if (!kind.statuses.includes(status)) fail(`${kind.title} has no status "${status}"; its statuses: ${kind.statuses.join(", ")}`);
}

/** `--set` and its synonym `--field`, which agents reach for after reading a kind's fields. */
function fieldPairs(options: { set?: string[]; field?: string[] }): string[] | undefined {
  const all = [...(options.set ?? []), ...(options.field ?? [])];
  return all.length ? all : undefined;
}

const fieldOption = () => new Option("--field <name=value...>", "Same as --set").hideHelp();

function line(o: any, kind?: ModObjectKind): string {
  const status = o.status ? `[${o.status}]` : "";
  return `${o.short_id.padEnd(9)} ${status.padEnd(14)} ${objectStatusIsDone(kind, o.status) ? "✓ " : ""}${o.title}`;
}

/**
 * The workspace a verb works in, resolved the way every work command does:
 * `--team` (a name, an id, or "personal"), else the calling session's own
 * workspace, else (at a person's shell) the active team, else personal.
 * Writes go exactly there; reads list exactly that workspace.
 */
async function scope(deps: WriteDeps, team: string | undefined, write: boolean): Promise<{ team_id?: string; personal?: boolean }> {
  try {
    const ws = write ? (await (await import("./writeWorkspace.js")).workspaceForWrite(deps, team)).ws : await readScope(deps, team);
    return ws.kind === "team" ? { team_id: ws.teamId } : { personal: true };
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

async function readScope(deps: WriteDeps, team: string | undefined): Promise<Workspace> {
  const { loadWorkspaceRoster, resolveWorkspaceForRead, sessionTeamStamp } = await import("./resolveWorkspace.js");
  const roster = await loadWorkspaceRoster(async () => await apiPost(deps, "/cli/teams", {}, { read: true }));
  const stamp = team ? null : await sessionTeamStamp((route, body) => apiPost(deps, route, body, { read: true, exitOnError: false }), deps.flow?.callingSession());
  return resolveWorkspaceForRead(roster, team, stamp);
}

export function registerObjCommand(program: Command, deps: PublishDeps): void {
  const obj = program.command("obj").alias("objects").description(commandGroup("obj").description);

  obj
    .command("kinds")
    .description("The object kinds your mods declare, with their statuses and fields")
    .option("--json", "As JSON")
    .action(async (options: { json?: boolean }) => {
      const all = await kinds(deps);
      if (options.json) return console.log(JSON.stringify(all, null, 2));
      if (!all.length) return console.log(`No object kinds yet. A mod declares one in codecast-mod.json under "objects".`);
      for (const k of all) {
        console.log(`${k.prefix.padEnd(8)} ${k.title}${k.plural ? ` (${k.plural})` : ""}  from ${k.mod}`);
        if (k.statuses?.length) console.log(`         statuses: ${k.statuses.join(" -> ")}`);
        if (k.fields) console.log(`         fields:   ${Object.entries(k.fields).map(([n, f]) => `${n} (${f.type}${f.options ? `: ${f.options.join("|")}` : ""})`).join(", ")}`);
      }
    });

  obj
    .command("ls <prefix>")
    .description("Objects of one kind, newest first; done ones hidden unless --all")
    .option("--status <name>", "Only this status")
    .option("--all", "Include done objects")
    .option("-n, --limit <n>", "How many", "50")
    .option("--team <name|id|personal>", "Which workspace (default: this session's own, else your active team)")
    .option("--json", "As JSON")
    .action(async (prefix: string, options: { status?: string; all?: boolean; limit?: string; team?: string; json?: boolean }) => {
      checkStatus(await kindOrFail(deps, prefix), options.status);
      const res = await apiPost(deps, "/cli/objects/list", { prefix, status: options.status, limit: Number(options.limit) || 50, ...(await scope(deps, options.team, false)) }, { read: true });
      const kind: ModObjectKind | undefined = res.kinds?.[prefix];
      const rows = (res.objects ?? []).filter((o: any) => options.all || options.status || !objectStatusIsDone(kind, o.status));
      if (options.json) return console.log(JSON.stringify(rows, null, 2));
      if (!rows.length) return console.log(`No ${prefix} objects${options.all ? "" : " open"}.`);
      for (const o of rows) console.log(line(o, kind));
    });

  obj
    .command("create <prefix> <title>")
    .alias("new")
    .description("File a new object; it starts in the kind's first status. A kind's fields and their allowed values: cast obj kinds")
    .option("--status <name>", "Start in another status")
    .option("--set <name=value...>", "A field value; repeat --set for each field")
    .addOption(fieldOption())
    .option("--body <markdown>", "Notes in markdown; '-' reads stdin")
    .option("--team <name|id|personal>", "Which workspace it belongs to (default: this session's own, else your active team)")
    .option("--json", "The created object as JSON")
    .addHelpText("after", `\nExample:\n  cast obj create bug "Login button misaligned on Safari" --set severity=p1 --set area=web/auth --body - <<'EOF'\n  Open /login in Safari 18; the button overlaps the footer\n  EOF`)
    .action(async (prefix: string, title: string, options: { status?: string; set?: string[]; field?: string[]; body?: string; team?: string; json?: boolean }) => {
      const kind = await kindOrFail(deps, prefix);
      checkStatus(kind, options.status);
      const fields = parseSets(kind, fieldPairs(options));
      const body = options.body === "-" ? await readStdin() : options.body;
      const where = await scope(deps, options.team, true);
      const res = await apiPost(deps, "/cli/objects/create", { prefix, title, status: options.status, fields, body, ...(where.team_id ? { team_id: where.team_id } : {}) });
      if (options.json) return console.log(JSON.stringify(res, null, 2));
      console.log(`ok ${res.short_id}  ${title}  ${webBaseUrl().replace(/\/$/, "")}/o/${res.short_id}`);
    });

  obj
    .command("show <id>")
    .description("One object: status, fields and notes")
    .option("--json", "As JSON")
    .action(async (id: string, options: { json?: boolean }) => {
      if (!OBJECT_SHORT_ID_RE.test(id.toLowerCase())) fail(`"${id}" is not an object id (<prefix>-<number>, like bug-14)`);
      const res = await apiPost(deps, "/cli/objects/get", { short_id: id }, { read: true });
      if (options.json) return console.log(JSON.stringify(res, null, 2));
      const o = res.object;
      const kind: ModObjectKind | undefined = res.kind;
      console.log(`${o.short_id}  ${o.title}${o.archived ? "  (archived: cast obj restore " + o.short_id + ")" : ""}`);
      if (o.status) console.log(`status:  ${o.status}${kind?.statuses ? `  (${kind.statuses.join(" -> ")})` : ""}`);
      for (const [name, f] of Object.entries(kind?.fields ?? {})) {
        const v = o.fields?.[name];
        if (v !== undefined && v !== null && v !== "") console.log(`${(f.label ?? name).padEnd(8)} ${typeof v === "object" ? JSON.stringify(v) : v}`);
      }
      console.log(`updated: ${new Date(o.updated_at).toISOString().slice(0, 16).replace("T", " ")}   ${webBaseUrl().replace(/\/$/, "")}/o/${o.short_id}`);
      if (o.body) console.log(`\n${o.body}`);
    });

  obj
    .command("set <id>")
    .description("Change an object's title, status, fields or notes")
    .option("--title <text>", "A new title")
    .option("--status <name>", "A new status")
    .option("--set <name=value...>", "A field value; repeat --set for each field; name= clears it")
    .addOption(fieldOption())
    .option("--body <markdown>", "Replace the notes; '-' reads stdin")
    .action(async (id: string, options: { title?: string; status?: string; set?: string[]; field?: string[]; body?: string }) => {
      if (!OBJECT_SHORT_ID_RE.test(id.toLowerCase())) fail(`"${id}" is not an object id (<prefix>-<number>, like bug-14)`);
      const kind = await kindOrFail(deps, id.toLowerCase().split("-")[0]);
      checkStatus(kind, options.status);
      const fields = parseSets(kind, fieldPairs(options));
      if (options.title === undefined && options.status === undefined && !fields && options.body === undefined) {
        fail("Nothing to change. Pass --title, --status, --set name=value or --body.");
      }
      const body = options.body === "-" ? await readStdin() : options.body;
      const res = await apiPost(deps, "/cli/objects/update", { short_id: id, title: options.title, status: options.status, fields, body });
      const changed = [options.title !== undefined && "title", options.status && `status ${options.status}`, ...Object.keys(fields ?? {}), options.body !== undefined && "notes"].filter(Boolean);
      console.log(`ok ${res.short_id}  ${changed.join(", ")}`);
    });

  obj
    .command("done <id>")
    .description("Move an object to its kind's last status")
    .action(async (id: string) => {
      const kind = await kindOrFail(deps, id.toLowerCase().split("-")[0]);
      const last = kind.statuses?.[kind.statuses.length - 1];
      if (!last) fail(`${kind.title} has no statuses`);
      const res = await apiPost(deps, "/cli/objects/update", { short_id: id, status: last });
      console.log(`ok ${res.short_id} -> ${last}`);
    });

  for (const [verb, archived] of [["archive", true], ["restore", false]] as const) {
    obj
      .command(`${verb} <id>`)
      .description(archived ? "Hide an object from lists and pages" : "Bring an archived object back")
      .action(async (id: string) => {
        const res = await apiPost(deps, "/cli/objects/update", { short_id: id, archived });
        console.log(`ok ${archived ? "archived" : "restored"} ${res.short_id}`);
      });
  }
}
