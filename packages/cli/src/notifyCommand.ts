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

// `cast notify focus`: "only my top priorities" (convex priorityFocus). The
// person's top N in each workspace ring, plus the priorities they said ring,
// minus the ones they said hold; sessions with no priority of theirs follow
// the unfiled switch. Anything held lands in the bell without a buzz.

export type FocusRow = { _id: string; short_id: string; title: string; workspace: string; workspace_name?: string; rank: number; rings: boolean; override: "always" | "never" | null };
export type FocusState = { focus: { on: boolean; top: number; unfiled?: boolean }; priorities: FocusRow[] };

/** The setting and each list, one line per priority: ● rings, ○ held, with the override that made it so. */
export function formatFocus(state: FocusState): string[] {
  const f = state.focus;
  if (!f.on) return ["Only my top priorities: off. Every session can buzz you.", "Turn it on: cast notify focus on --top 3"];
  const lines = [`Only my top priorities: on, top ${f.top} of each list. Sessions with no priority of yours: ${f.unfiled ? "ring" : "held"}.`];
  const byWs = new Map<string, FocusRow[]>();
  for (const p of state.priorities) byWs.set(p.workspace, [...(byWs.get(p.workspace) ?? []), p]);
  for (const [ws, rows] of byWs) {
    lines.push("", rows[0]?.workspace_name ?? ws);
    for (const p of rows) {
      const mark = p.rings ? "●" : "○";
      const why = p.override === "always" ? "  (always rings)" : p.override === "never" ? "  (held by you)" : "";
      lines.push(`  ${mark} ${String(p.rank).padStart(2)}  ${p.short_id.padEnd(8)} ${p.title}${why}`);
    }
  }
  return lines;
}

const FOCUS_REASON: Record<string, string> = {
  off: "rings: focus is off",
  not_yours: "rings: it is someone else's session reaching you",
  session_setting: "rings: you set this session to notify you",
  in_set: "rings: it serves a priority in your focus",
  out_of_set: "held: it serves a priority outside your focus",
  unfiled_rings: "rings: it serves no priority of yours, and those ring",
  unfiled_held: "held: it serves no priority of yours",
};

/** One line saying why a session rings or is held. */
export function formatFocusWhy(r: { reason: string; title: string; priority: { short_id: string; rank: number | null; title: string } | null }): string {
  const p = r.priority ? ` (${r.priority.short_id}${r.priority.rank != null ? `, #${r.priority.rank}` : ", not active"}: ${r.priority.title})` : "";
  return `${r.title}: ${FOCUS_REASON[r.reason] ?? r.reason}${p}`;
}

/** `cast notify focus`, as a subcommand of `cast notify` (returned, so the chain that builds `notify` ends here). */
export function registerNotifyFocus<C extends { command(name: string): any }>(readConfig: () => { convex_url?: string; auth_token?: string } | null, notify: C): C {
  notify
    .command("focus")
    .description(
      "Only my top priorities: while on, a session waiting on you, asking permission,\n" +
      "failing or asking a decision buzzes you only when it serves one of your top N\n" +
      "priorities in its workspace, or one you said rings; the rest land in the bell\n" +
      "without a buzz. Same setting as Settings > Notifications.\n\n" +
      "Examples:\n" +
      "  cast notify focus                     # the setting and which priorities ring\n" +
      "  cast notify focus on --top 3\n" +
      "  cast notify focus --ring pri-12       # rings whatever its rank\n" +
      "  cast notify focus --hold pri-4        # never rings, whatever its rank\n" +
      "  cast notify focus --unfiled ring      # sessions with no priority ring (or: hold)\n" +
      "  cast notify focus --why jx7c6zk       # why a session rings or is held\n" +
      "  cast notify focus off",
    )
    .argument("[state]", "on | off")
    .option("--top <n>", "How many of each priority list ring (1-10)")
    .option("--ring <priorities...>", "These priorities ring whatever their rank")
    .option("--hold <priorities...>", "These priorities never ring")
    .option("--unfiled <ring|hold>", "Whether sessions with no priority of yours ring")
    .option("--why <session>", "Why a session rings or is held")
    .action(async (state: string | undefined, opts: { top?: string; ring?: string[]; hold?: string[]; unfiled?: string; why?: string }) => {
      const config = readConfig();
      if (!config?.convex_url || !config.auth_token) {
        console.error("Not signed in: run cast auth first");
        process.exit(1);
      }
      const { ConvexHttpClient } = await import("convex/browser");
      const client = new ConvexHttpClient(config.convex_url) as any;
      const api_token = config.auth_token;
      try {
        if (opts.why) {
          const r = await client.query("priorityFocus:why", { api_token, conversation_id: opts.why });
          if (!r) throw new Error(`No session ${opts.why} that you can read`);
          console.log(formatFocusWhy(r));
          return;
        }
        if (state && state !== "on" && state !== "off") throw new Error("Say on or off");
        if (opts.unfiled && opts.unfiled !== "ring" && opts.unfiled !== "hold") throw new Error("--unfiled takes ring or hold");
        const top = opts.top !== undefined ? Number(opts.top) : undefined;
        if (top !== undefined && !Number.isFinite(top)) throw new Error("--top takes a number from 1 to 10");
        const set = (args: Record<string, unknown>) => client.mutation("priorityFocus:set", { api_token, ...args });
        if (state || top !== undefined || opts.unfiled) {
          await set({ ...(state ? { on: state === "on" } : {}), ...(top !== undefined ? { top } : {}), ...(opts.unfiled ? { unfiled: opts.unfiled === "ring" } : {}) });
        }
        for (const priority of opts.ring ?? []) await set({ priority, rings: true });
        for (const priority of opts.hold ?? []) await set({ priority, rings: false });
        for (const line of formatFocus(await client.query("priorityFocus:get", { api_token }))) console.log(line);
      } catch (err: any) {
        console.error(String(err?.message ?? err).replace(/^.*Uncaught Error: /s, "").split("\n")[0]);
        process.exit(1);
      }
    });
  return notify;
}
