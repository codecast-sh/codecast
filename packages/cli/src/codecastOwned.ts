/**
 * What codecast itself installs into a user's home, in one importable table.
 *
 * Three writers used to carry these names as private literals: the hook
 * installer (now harnessHooksInstall.ts, then literals in index.ts), the
 * orchestration installer (skill dir, three agent files, the
 * `/.codecast/orchestration/` marker its settings.json hooks are found by) and
 * stableContextHooks.ts (`stable-feed.sh`, `stable-feed-rest.sh`). The cloud home mirror (cloud/mirror)
 * needs the same list to know what NOT to ship: a codecast-owned skill or
 * hook shipped as user content would be pruned the moment the laptop turned
 * the feature off, and re-created by the host a minute later. index.ts cannot
 * be imported for this (it calls program.parse on load), so the names live
 * here and index.ts / stableContext.ts import them.
 */

import * as path from "node:path";

/** The hook scripts codecast writes into ~/.claude/hooks/. */
export const CODECAST_HOOK_SCRIPTS = [
  "codecast-status.sh",
  "codecast-shell-changes.sh",
  "codecast-prompt.sh",
  "session-register.sh",
  "thread-state.sh",
  "task-pulse.sh",
  "task-context.sh",
  "stable-feed.sh",
  "stable-feed-rest.sh",
  "codecast-session-trailer.sh",
] as const;

/**
 * The statusline hook (statuslineHook.ts), registered as the statusLine
 * command rather than under a hook event; harnessHooksInstall.ts writes it
 * with the rest. Owned like the others: a copy
 * mirrored to a host is overwritten there and reads as a remote edit.
 */
export const STATUSLINE_HOOK_SCRIPT = "codecast-statusline.sh";

/** The stable-context SessionStart hook files (installed by stableContextHooks.ts): the org block, and everything after it. */
export const STABLE_FEED_HOOK_FILE = "stable-feed.sh" satisfies (typeof CODECAST_HOOK_SCRIPTS)[number];
export const STABLE_FEED_REST_HOOK_FILE = "stable-feed-rest.sh" satisfies (typeof CODECAST_HOOK_SCRIPTS)[number];

/** Where the mirror leaves, on a host, which codecast Codex hooks its owner approved (codexHookTrust.ts).
 *  Not under ~/.codecast: an older host refuses a push that writes there. */
export const CODEX_HOOK_APPROVAL_REL = ".codex/codecast-hook-approval.json";

/** Orchestration hook commands live under this path; it is how their
 *  settings.json entries are recognised and replaced. */
export const ORCH_MARKER = "/.codecast/orchestration/";

/** Home-relative path of the orchestration skill directory. */
export const ORCH_SKILL_REL = ".claude/skills/codecast-orchestrate";

export const CODECAST_SKILL_NAMES = [
  "cast-why",
  "cast-conflicts",
  "cast-second-opinion",
  "cast-standup",
  "cast-pickup",
  "cast-handoff",
  "cast-plan",
  "cast-research",
  "cast-ship",
  "cast-deploy",
  "cast-verify",
  "cast-review",
  "cast-learn",
  "cast-morning",
  "cast-eod",
  "cast-bakeoff",
  "cast-lessons",
  "cast-pass",
  "cast-ask-team",
  "cast-triage",
  "cast-from-call",
  "cast-loop",
  "cast-worktree",
  "cast-rethink",
  "cast-org",
  "cast-mod",
  "cast-motion",
  "cast-dashboard",
] as const;

/** The agent definitions the orchestration snippet installs under ~/.claude/agents/. */
export const ORCH_AGENT_FILES = ["implementer.md", "reviewer.md", "critic.md"] as const;

/**
 * Every home-relative path codecast owns. A path equal to one of these, or
 * under one of the directories, is never mirrored and never pruned.
 */
export const CODECAST_OWNED_HOME_PATHS: readonly string[] = [
  ORCH_SKILL_REL,
  ...CODECAST_SKILL_NAMES.map((name) => `.claude/skills/${name}`),
  ...ORCH_AGENT_FILES.map((f) => `.claude/agents/${f}`),
  ...[...CODECAST_HOOK_SCRIPTS, STATUSLINE_HOOK_SCRIPT].map((f) => `.claude/hooks/${f}`),
  // The rules file older codecast releases wrote; `cast uninstall` still removes it.
  ".cursor/rules/codecast.mdc",
  ".codecast",
];

/**
 * Is this hook command one codecast installed? True for the hook
 * scripts (by basename, any home), for anything under a `.codecast/hooks/`
 * directory (the codex/cursor/opencode stable-feed wrappers) and for the
 * orchestration scripts (`/.codecast/orchestration/`). A user's own hook that
 * happens to sit in the same ~/.claude/hooks directory is not.
 */
export function isCodecastHookCommand(command: string | undefined | null, home?: string): boolean {
  if (typeof command !== "string" || !command.trim()) return false;
  if (command.includes(ORCH_MARKER)) return true;
  if (command.includes("/.codecast/hooks/")) return true;
  if (home && command.includes(path.posix.join(home, ".codecast", "hooks") + "/")) return true;
  const first = command.trim().split(/\s+/)[0] ?? "";
  const base = path.posix.basename(first);
  return base === STATUSLINE_HOOK_SCRIPT || (CODECAST_HOOK_SCRIPTS as readonly string[]).includes(base);
}

/** Is this home-relative path (posix) one codecast owns, or inside one? */
export function isCodecastOwnedHomePath(rel: string): boolean {
  const clean = rel.replace(/^\.\//, "").replace(/\/+$/, "");
  // `.codecast-owned.<file>` beside a settings file is the ownership ledger applyOwnedJson keeps (capabilities/ownedJson.ts).
  if (path.posix.basename(clean).startsWith(".codecast-owned.")) return true;
  return CODECAST_OWNED_HOME_PATHS.some((owned) => clean === owned || clean.startsWith(`${owned}/`));
}
