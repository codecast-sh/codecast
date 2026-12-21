import type { Command } from "commander";
import { c } from "./colors.js";
import { commandGroup } from "./commandGroupLookup.js";
import type { GroupDeps } from "./commandGroupTypes.js";

// `cast notify`: how loudly the person hears one session (convex
// sessionWatch). The same four levels as the session menu's Notifications
// submenu on the web and the phone.

export type NotifyLevel = "default" | "all" | "needs_input" | "muted";

const WORDS: Record<string, NotifyLevel> = {
  all: "all",
  every: "all",
  "needs-input": "needs_input",
  needs_input: "needs_input",
  input: "needs_input",
  mute: "muted",
  muted: "muted",
  default: "default",
  unmute: "default",
  off: "default",
};

export const NOTIFY_LEVEL_LABEL: Record<NotifyLevel, string> = {
  default: "default (the usual rules and your mutes)",
  all: "every message",
  needs_input: "every time it needs input",
  muted: "muted",
};

/** The level a typed word names, or null for a word that names none. */
export function parseNotifyLevel(word: string): NotifyLevel | null {
  return WORDS[word.trim().toLowerCase()] ?? null;
}

export type NotifyRow = { conversation_id: string; level: Exclude<NotifyLevel, "default">; updated_at: number };

/** One line per session setting, newest first. */
export function formatNotifyList(rows: NotifyRow[], titleOf: (id: string) => string): string[] {
  if (rows.length === 0) return ["No session has its own notification setting: every one follows the default."];
  return [...rows]
    .sort((a, b) => b.updated_at - a.updated_at)
    .map((r) => `${r.conversation_id.slice(0, 7)}  ${NOTIFY_LEVEL_LABEL[r.level].padEnd(26)}  ${titleOf(r.conversation_id)}`.trimEnd());
}

// `cast notify focus`: "only my top priorities" (convex priorityFocus). Each
// workspace has its own line: All (every session buzzes you) or a top N, under
// which only sessions on your top N priorities there buzz you; the rest land
// in the bell without a buzz.

export type FocusLine = { workspace: string; name: string; top: number | null };

/** One line per workspace: its name and All or Top N. */
export function formatFocus(lines: FocusLine[]): string[] {
  const width = Math.max(0, ...lines.map((l) => l.name.length));
  return lines.map((l) => `${l.name.padEnd(width)}  ${l.top == null ? "All" : `Top ${l.top}`}`);
}

const FOCUS_REASON: Record<string, string> = {
  off: "rings: no workspace is set to its top priorities",
  not_yours: "rings: it is someone else's session reaching you",
  session_setting: "rings: you set this session to notify you",
  priority_session: "rings: it is a priority's own session, which reaches you whatever the priority's rank",
  all: "rings: its workspace is set to All",
  in_top: "rings: it serves one of your top priorities",
  out_of_top: "held: it serves a priority outside your top",
  no_priority: "held: it serves no priority of yours",
};

/** One line saying why a session rings or is held. */
export function formatFocusWhy(r: { reason: string; title: string; top?: number | null; priority: { short_id: string; rank: number | null; title: string } | null }): string {
  const top = r.top != null ? ` ${r.top}` : "";
  const reason = (FOCUS_REASON[r.reason] ?? r.reason).replace("your top", `your top${top}`);
  const p = r.priority ? ` (${r.priority.short_id}${r.priority.rank != null ? `, #${r.priority.rank}` : ", not active"}: ${r.priority.title})` : "";
  return `${r.title}: ${reason}${p}`;
}

/** A signed-in client for the convex functions `cast notify` calls, or exit. */
async function notifyClient(deps: GroupDeps): Promise<{ client: any; api_token: string }> {
  const config = deps.readConfig();
  if (!config?.convex_url || !config.auth_token) {
    console.error("Not signed in: run cast auth first");
    process.exit(1);
  }
  const { ConvexHttpClient } = await import("convex/browser");
  return { client: new ConvexHttpClient(config.convex_url) as any, api_token: config.auth_token };
}

export function registerNotifyCommand(program: Command, deps: GroupDeps): void {
  const notify = program
    .command("notify")
    .description(commandGroup("notify").description)
    .argument("[session]", "Session short ID (default: current session)")
    .argument("[level]", "all | needs-input | mute | default")
    .option("--list", "List every session that has its own notification setting")
    .action(async (session: string | undefined, level: string | undefined, opts: { list?: boolean }) => {
      const { client, api_token } = await notifyClient(deps);
      if (opts.list) {
        const rows = await client.query("sessionWatch:listMine", { api_token });
        for (const line of formatNotifyList(rows, () => "")) console.log(line);
        return;
      }
      // One argument is a level for the current session when it names one.
      if (session && !level && parseNotifyLevel(session)) {
        level = session;
        session = undefined;
      }
      const parsed = level ? parseNotifyLevel(level) : null;
      if (!parsed) {
        console.error("Name a level: all, needs-input, mute or default (e.g. cast notify jx7c6zk needs-input)");
        process.exit(1);
      }
      const target = session || deps.detectCurrentSessionId();
      if (!target) {
        console.error("No session given and none detected: pass a short ID (e.g. cast notify jx7c6zk all)");
        process.exit(1);
      }
      try {
        const result = await client.mutation("sessionWatch:setLevel", { api_token, conversation_id: target, level: parsed });
        console.log(`${c.green}ok${c.reset} ${c.cyan}${String(result.conversation_id).slice(0, 7)}${c.reset} notifies you: ${NOTIFY_LEVEL_LABEL[parsed]}`);
      } catch (err: any) {
        console.error(/not found/i.test(String(err?.message)) ? `No session ${target} that you can read` : `Could not set it: ${err?.message ?? err}`);
        process.exit(1);
      }
    });

  notify
    .command("focus")
    .description(
      "Only my top priorities: in a workspace set to a top N, a session waiting on\n" +
      "you, asking permission, failing or asking a decision buzzes you only when it\n" +
      "serves one of your top N priorities there; the rest land in the bell without\n" +
      "a buzz. All, the default, lets every session buzz you. Same setting as\n" +
      "Settings > Notifications > Sessions.\n\n" +
      "Examples:\n" +
      "  cast notify focus                        # each workspace's line\n" +
      "  cast notify focus 10 --workspace Codecast # only your top 10 there buzz you\n" +
      "  cast notify focus 3 --workspace Personal\n" +
      "  cast notify focus all --workspace Codecast # every session there buzzes you\n" +
      "  cast notify focus --why jx7c6zk          # why a session rings or is held",
    )
    .argument("[top]", "all | 1-10")
    .option("--workspace <name>", "Which workspace's line: a team name or Personal (needed when you are in more than one)")
    .option("--why <session>", "Why a session rings or is held")
    .action(async (top: string | undefined, opts: { workspace?: string; why?: string }) => {
      const { client, api_token } = await notifyClient(deps);
      try {
        if (opts.why) {
          const r = await client.query("priorityFocus:why", { api_token, conversation_id: opts.why });
          if (!r) throw new Error(`No session ${opts.why} that you can read`);
          console.log(formatFocusWhy(r));
          return;
        }
        let lines: FocusLine[] = await client.query("priorityFocus:get", { api_token });
        if (top !== undefined) {
          const n = top.trim().toLowerCase() === "all" ? null : Number(top);
          if (n !== null && !Number.isFinite(n)) throw new Error("Say all or a number from 1 to 10");
          if (!opts.workspace && lines.length > 1) throw new Error(`Say which workspace: --workspace ${lines.map((l) => JSON.stringify(l.name)).join(" | ")}`);
          await client.mutation("priorityFocus:set", { api_token, workspace: opts.workspace ?? lines[0].workspace, top: n });
          lines = await client.query("priorityFocus:get", { api_token });
        }
        for (const line of formatFocus(lines)) console.log(line);
      } catch (err: any) {
        console.error(String(err?.message ?? err).replace(/^.*Uncaught Error: /s, "").split("\n")[0]);
        process.exit(1);
      }
    });
}
