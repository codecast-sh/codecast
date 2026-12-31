// `cast stack` — decision stacks (docs/architecture/decisions-as-documents.md
// D5): an ordered set of decisions one person clears in one sitting, with a
// policy. An agent creates one for a checklist of related asks, appends with
// `cast decide --stack ds-N`, and sets a policy: `auto-default:<dur>` answers
// advisory members with their default when the deadline passes (blocking
// members never auto answer). Giving the stack to a role, which then answers every
// open category for its members, takes a signed-in person on the stack's page: the
// server refuses `delegate` and `--delegate` from here and names that page.
//
//   cast stack create "<title>" [--policy auto-default:24h] [--delegate @handle]
//   cast stack ls [--all]
//   cast stack show ds-N
//   cast stack add ds-N sd-N
//   cast stack remove ds-N sd-N
//   cast stack reorder ds-N sd-a,sd-b,…
//   cast stack policy ds-N [--auto-default 24h | --no-auto-default] [--delegate @handle] [--due <when> | --no-due]
//   cast stack delegate ds-N @handle
//
// The due time (the-line.md L10) is when the person means to have cleared the
// stack; the queue shows it on the group header and sorts overdue first.
//
// Routes: /cli/stack/<verb> in http.ts (decisionStacks.ts).
import type { Command } from "commander";
import { parseApiAnswer, type PublishDeps } from "./castApi.js";
import { cliFetch } from "./cliHttp.js";
import { fmt } from "./colors.js";
import { commandGroup } from "./commandGroupLookup.js";
import { formatAge, formatDecisionList, type DecisionRow } from "./decideCommand.js";

export interface StackRow {
  _id: string;
  short_id: string;
  title: string;
  status: "open" | "done";
  policy: { auto_default_after_ms?: number; delegate_role_id?: string; due_at?: number };
  decision_ids: string[];
  total: number;
  resolved: number;
  pending: number;
  next_short_id?: string;
  created_at: number;
  updated_at: number;
}

// The one duration grammar lives in shared/time, so the stack policy, grants
// and app connector watches read "24h" the same way.
import { parseDuration, formatDuration } from "@codecast/shared/time";
import { countOption, unknownVerbError, wrongKindIdError } from "./argChecks.js";
export { parseDuration, formatDuration };

// `--policy auto-default:24h` on create, and any future `name:value` pair.
export function parsePolicyArg(raw: string): { auto_default_after_ms?: number } {
  const idx = raw.indexOf(":");
  const name = (idx === -1 ? raw : raw.slice(0, idx)).trim();
  const value = idx === -1 ? "" : raw.slice(idx + 1).trim();
  if (name === "auto-default") {
    if (!value) throw new Error("--policy auto-default needs a duration: auto-default:24h");
    return { auto_default_after_ms: parseDuration(value) };
  }
  throw new Error(`Unknown policy "${name}". Policies: auto-default:<duration>`);
}

// `--due <when>`: a duration from now (3h, 2d), "today" or "tomorrow" (end of
// that day, local time), a date (2026-09-20, end of that day), or a full
// date and time (2026-09-20T15:00, ISO). Returns unix milliseconds.
export function parseDue(raw: string, now: number = Date.now()): number {
  const text = raw.trim().toLowerCase();
  if (!text) throw new Error("--due needs a time: 3h, tomorrow, 2026-09-20");
  const endOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 0, 0).getTime();
  if (text === "today") return endOfDay(new Date(now));
  if (text === "tomorrow") return endOfDay(new Date(now + 86_400_000));
  if (/^\d+(?:\.\d+)?\s*(ms|s|m|h|d)$/.test(text)) return now + parseDuration(text);
  const bareDate = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (bareDate) {
    const d = new Date(parseInt(bareDate[1], 10), parseInt(bareDate[2], 10) - 1, parseInt(bareDate[3], 10));
    if (isNaN(d.getTime())) throw new Error(`"${raw}" is not a date`);
    return endOfDay(d);
  }
  const parsed = Date.parse(raw.trim());
  if (isNaN(parsed)) throw new Error(`"${raw}" is not a time (use 3h, tomorrow, 2026-09-20, or 2026-09-20T15:00)`);
  return parsed;
}

export function formatDue(dueAt: number, now: number = Date.now()): string {
  const when = new Date(dueAt);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}`;
  return dueAt < now ? `overdue since ${stamp}` : `due ${stamp}`;
}

export function describePolicy(policy: StackRow["policy"], delegateName?: string, now: number = Date.now()): string {
  const parts: string[] = [];
  if (policy.auto_default_after_ms) parts.push(`auto default after ${formatDuration(policy.auto_default_after_ms)}`);
  if (policy.delegate_role_id) parts.push(`delegated to ${delegateName ?? policy.delegate_role_id}`);
  if (policy.due_at) parts.push(formatDue(policy.due_at, now));
  return parts.length ? parts.join(", ") : "no policy";
}

// `cast stack reorder ds-N sd-a,sd-b`: the wire takes raw decision ids in
// the new order, so each short id is resolved against the stack's members.
// Every member must appear exactly once.
export function resolveReorderIds(members: { _id: string; short_id?: string }[], refs: string[]): string[] {
  const ids = refs.map((ref) => {
    const m = members.find((d) => d.short_id === ref || d._id === ref);
    if (!m) throw new Error(`${ref} is not a member of this stack`);
    return m._id;
  });
  if (new Set(ids).size !== ids.length) throw new Error("A decision appears twice in the new order");
  if (ids.length !== members.length) {
    const missing = members.filter((d) => !ids.includes(d._id)).map((d) => d.short_id ?? d._id);
    throw new Error(`The new order must name every member; missing: ${missing.join(", ")}`);
  }
  return ids;
}

export function formatStackList(rows: StackRow[], now: number = Date.now(), limit = Infinity): string {
  if (rows.length === 0) return "No decision stacks. Create one: cast stack create \"<title>\" [--policy auto-default:24h].";
  const more = rows.length > limit ? `\n${rows.length - limit} more; show them with -n ${rows.length}.` : "";
  return rows.slice(0, limit)
    .map((s) => {
      const mark = s.status === "open" ? "●" : "○";
      const progress = `${s.resolved}/${s.total}`;
      const next = s.next_short_id ? `  next ${s.next_short_id}` : "";
      return `${mark} ${s.short_id}  ${s.title}  ${progress} resolved${next}  (${describePolicy(s.policy, undefined, now)}; ${formatAge(now - s.created_at)})`;
    })
    .join("\n") + more;
}

const STACK_VERBS = ["create", "ls", "list", "show", "add", "remove", "rm", "reorder", "policy", "delegate"];

function fail(message: string): never {
  console.error(fmt.error(message));
  process.exit(1);
}

async function stackApi(deps: PublishDeps, verb: string, body: Record<string, unknown>): Promise<any> {
  const { siteUrl, apiToken } = deps.getCliEndpoint();
  const response = await cliFetch(`${siteUrl}/cli/stack/${verb}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: apiToken, ...body }),
  });
  const parsed = parseApiAnswer(`/cli/stack/${verb}`, response, await response.text(), { read: verb === "ls" || verb === "show" });
  if ("failure" in parsed) fail(parsed.failure);
  const result = parsed.result;
  if (result?.error) fail(String(result.error));
  return result;
}

function looksLikeStackId(value: string | undefined): boolean {
  return !!value && (/^ds-\d+$/.test(value) || /^[a-z0-9]{20,}$/i.test(value));
}

export function registerStackCommand(program: Command, deps: PublishDeps): void {
  program
    .command("stack")
    .description(commandGroup("stack").description)
    .argument("[sub]", "create | ls | show | add | remove | reorder | policy | delegate")
    .argument("[args...]", "subcommand arguments")
    .option("--policy <spec>", "create: auto-default:<duration> (advisory members answer with their default after it)")
    .option("--delegate <handle>", "create/policy: the role (@handle or or-N) that answers every open category for the stack's members")
    .option("--auto-default <duration>", "policy: set the auto default deadline (30m, 24h, 2d)")
    .option("--no-auto-default", "policy: clear the auto default deadline")
    .option("--due <when>", "policy: when you mean to have cleared the stack (3h, tomorrow, 2026-09-20); the queue sorts overdue stacks first")
    .option("--no-due", "policy: clear the due time")
    .option("--all", "ls: include done stacks")
    .option("-n, --limit <n>", "ls: how many stacks to print, newest first", countOption, 20)
    .option("--session <id>", "Session whose team scopes the stack (default: detect current)")
    .option("--json", "Machine-readable output")
    .action(async (sub: string | undefined, rest: string[], options: any) => {
      const usage = 'Usage: cast stack create "<title>" | ls | show ds-N | add ds-N sd-N | remove ds-N sd-N | reorder ds-N sd-a,sd-b | policy ds-N … | delegate ds-N @handle';
      if (!sub) fail(usage);
      if (!STACK_VERBS.includes(sub)) {
        fail(unknownVerbError("stack", sub, STACK_VERBS, { shown: STACK_VERBS.filter((v) => v !== "list" && v !== "rm") }));
      }

      if (sub === "create") {
        const title = rest.join(" ").trim();
        if (!title) fail('Usage: cast stack create "<title>" [--policy auto-default:24h] [--delegate @handle]');
        let policy: { auto_default_after_ms?: number } | undefined;
        if (options.policy) {
          try {
            policy = parsePolicyArg(options.policy);
          } catch (err) {
            fail(err instanceof Error ? err.message : String(err));
          }
        }
        const sessionId = options.session || deps.detectCurrentSessionId() || undefined;
        const result = await stackApi(deps, "create", { title, session_id: sessionId, policy, delegate: options.delegate });
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else {
          console.log(`${fmt.success("Stack created:")} ${result.short_id}  ${title}`);
          if (policy?.auto_default_after_ms) console.log(fmt.muted(`  advisory members answer with their default after ${formatDuration(policy.auto_default_after_ms)}`));
          if (result.delegated) console.log(fmt.muted(`  delegated to ${result.delegated.role?.name ?? options.delegate} (${result.delegated.grants_created} grants)`));
          console.log(fmt.muted(`  append with: cast decide "<question>" -o … --stack ${result.short_id}`));
        }
        return;
      }

      if (sub === "ls" || sub === "list") {
        const result = await stackApi(deps, "ls", { include_done: !!options.all });
        const rows: StackRow[] = result.stacks ?? [];
        if (options.json) console.log(JSON.stringify(rows, null, 2));
        else {
          console.log(formatStackList(rows, Date.now(), options.limit));
        }
        return;
      }

      const target = rest[0];
      if (!target) fail(`Usage: cast stack ${sub} ds-N${sub === "add" || sub === "remove" || sub === "rm" ? " sd-N" : sub === "reorder" ? " sd-a,sd-b" : sub === "delegate" ? " @handle" : ""}. Stack ids: cast stack ls`);
      if (!looksLikeStackId(target)) fail(wrongKindIdError(target, { kind: "stack", example: "ds-12", find: "cast stack ls lists them" }));

      if (sub === "show") {
        const result = await stackApi(deps, "show", { stack: target });
        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        const s: StackRow = result.stack;
        console.log(formatStackList([s]));
        if (result.delegate_role) console.log(fmt.muted(`  delegate: ${result.delegate_role.name} (@${result.delegate_role.handle})`));
        const members: DecisionRow[] = (result.decisions ?? []).map((d: any) => ({ ...d, id: d._id }));
        if (members.length) console.log("\n" + formatDecisionList(members));
        return;
      }

      if (sub === "add") {
        const decision = rest[1];
        if (!decision) fail("Usage: cast stack add ds-N sd-N");
        const result = await stackApi(deps, "add", { stack: target, decision });
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else console.log(`${fmt.success("Added:")} ${result.decision?.short_id ?? decision} → ${result.stack?.short_id ?? target}`);
        return;
      }

      if (sub === "remove" || sub === "rm") {
        const decision = rest[1];
        if (!decision) fail("Usage: cast stack remove ds-N sd-N");
        const result = await stackApi(deps, "remove", { stack: target, decision });
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else console.log(`${fmt.success("Removed:")} ${decision} from ${target}. The decision stays open on its own.`);
        return;
      }

      if (sub === "reorder") {
        const refs = rest.slice(1).flatMap((r) => r.split(",")).map((r) => r.trim()).filter(Boolean);
        if (refs.length === 0) fail("Usage: cast stack reorder ds-N sd-a,sd-b,… (every member, in the new order)");
        const shown = await stackApi(deps, "show", { stack: target });
        let decision_ids: string[];
        try {
          decision_ids = resolveReorderIds(shown.decisions ?? [], refs);
        } catch (err) {
          fail(err instanceof Error ? err.message : String(err));
        }
        const result = await stackApi(deps, "reorder", { stack: target, decision_ids });
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else console.log(`${fmt.success("Reordered:")} ${target}  ${refs.join(" → ")}`);
        return;
      }

      if (sub === "policy" || sub === "delegate") {
        const body: Record<string, unknown> = { stack: target };
        if (sub === "delegate") {
          if (!rest[1]) fail("Usage: cast stack delegate ds-N @handle");
          body.delegate = rest[1];
        } else {
          if (options.delegate) body.delegate = options.delegate;
          if (options.autoDefault === false) body.clear_auto_default = true;
          else if (typeof options.autoDefault === "string") {
            try {
              body.auto_default_after_ms = parseDuration(options.autoDefault);
            } catch (err) {
              fail(err instanceof Error ? err.message : String(err));
            }
          }
          if (options.due === false) body.clear_due = true;
          else if (typeof options.due === "string") {
            try {
              body.due_at = parseDue(options.due);
            } catch (err) {
              fail(err instanceof Error ? err.message : String(err));
            }
          }
          if (Object.keys(body).length === 1) fail("Nothing to change. Pass --auto-default <duration>, --no-auto-default, --due <when>, --no-due, or --delegate @handle.");
        }
        const result = await stackApi(deps, "policy", body);
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else {
          console.log(`${fmt.success("Policy updated:")} ${result.short_id ?? target}  ${describePolicy(result.policy ?? {}, result.delegated?.role?.name)}`);
          if (result.delegated) console.log(fmt.muted(`  ${result.delegated.grants_created} grants created for ${result.delegated.role?.name}; pending members now held by that role`));
        }
        return;
      }

      fail(usage);
    });
}
