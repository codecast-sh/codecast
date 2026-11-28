// Per-snippet version labels. These are NOT the rewrite key: the installer
// decides reinstalls by a content hash of the body it ships (snippetStale /
// stampSnippet, ./snippets.ts), so editing a body needs no bump here. They are
// written alongside the hash as a display value and as a compat shadow — an
// older CLI compares its own constant against the config key, so a downgrade
// still finds the value it expects instead of rewriting on every run. Bump one
// when you want the recorded version to say something meaningful to a human.
//
// They live beside the snippet code rather than in ./update.ts: they say
// nothing about the self updater, which is now @platform/cli-kit/update.
// ./update.ts re-exports every getter here, so existing importers are unchanged.

const MEMORY_VERSION = "14"; // bumped: --state done / dormant, states answer who acts next
const TASK_VERSION = "9"; // bumped: product events and --source, and the external data verbs (sources, events, replay, metrics, connector)
const WORK_VERSION = "12"; // bumped: hand a code change off with a change guide (--guide)
const WORKFLOW_VERSION = "2";
const MESSAGING_VERSION = "10";
const VISUAL_VERSION = "8"; // 8: no password prompt for published pages; 7: image sizing, "wide"/"small" titles; 6: image captions from alt text + side-by-side rows for adjacent images
const FORKS_VERSION = "9"; // 9: scratch files, patches and backups go in $TMPDIR or the repo's git directory, never a new folder in a project root; 8: with N directions this thread takes the first; a branch is seeded as its human's own turn, never a message from the parent
const PUBLISH_VERSION = "7"; // 7: names live data and page state; 6: publish open, gate only when the human asks
const BROWSER_VERSION = "18"; // 18: setup and grants go through the card or a cast decide --run Yes card, never a command for the human; 17: bumped: reuse abandoned Cast tabs on the same URL; Grok is not keyed by pane
const CHAT_VERSION = "1"; // first release: channels, threads, search, anchor replies
const DECIDE_VERSION = "5"; // v5: --run --on laptop, never "run cast …" to the person; v4: v4: the card is written for someone who never saw the session, recommendation first, in a minute; v3: never post a probe or test decision
const CALLS_VERSION = "6"; // 6: filmed lines marked in the transcript, --crop and --tiles for small screen text; 5: a frame is shown by its citation, --share is public and only on request, the snap spellings; 4: cast call snap, frames of a recorded call; 3: cl-N short ids and cl-N:a-b line embeds
const LIMITS_VERSION = "2"; // 2: a subagent or workflow agent stopped on a limit gets its work run again; 1: usage limits are a pause, not a stop; cast usage
const COMPUTER_VERSION = "2"; // 2: grants go through the setup card, never a command for the human; 1: first release: cast computer, the macOS accessibility loop
const CHECK_VERSION = "2"; // 2: a worktree is made with cast ws acquire, never a raw git worktree add; 1: first release: cast check, one shared tsc watcher per tree and project
const SIM_VERSION = "1"; // first release: cast sim, the shared simulator pool on a laptop or a cloud Mac
const VAULT_VERSION = "1"; // first release: cast vault, credentials from the team's Vault instead of the conversation
const SKILLS_VERSION = "6"; // 6: cast-pass and cast-handoff say passing adds an owner and you stay one; 5: cast-deploy names gate, rollout and follow --jobs; 4: cast-deploy, a release through the repository's deploy targets; 3: cast-ship ships a whole shared checkout with cast ship checkout
const PR_VERSION = "2"; // bumped: cast pr create, the change guide as the walkthrough
const MODS_VERSION = "1"; // first release: cast mod, panes, commands and fences in the app
const STATE_VERSION = "8"; // 8: You: names a card, link or choice, never a command to type; 7: 7: the note's shape, a headline then You / Done / Next; 6: blocked declaration resurfaces a stashed session (the attention claim)

export function getMemoryVersion(): string {
  return MEMORY_VERSION;
}

export function getTaskVersion(): string {
  return TASK_VERSION;
}

export function getWorkVersion(): string {
  return WORK_VERSION;
}

export function getWorkflowVersion(): string {
  return WORKFLOW_VERSION;
}

export function getMessagingVersion(): string {
  return MESSAGING_VERSION;
}

export function getVisualVersion(): string {
  return VISUAL_VERSION;
}

export function getForksVersion(): string {
  return FORKS_VERSION;
}

export function getStateVersion(): string {
  return STATE_VERSION;
}

export function getPublishVersion(): string {
  return PUBLISH_VERSION;
}

export function getBrowserVersion(): string {
  return BROWSER_VERSION;
}

export function getChatVersion(): string {
  return CHAT_VERSION;
}

export function getDecideVersion(): string {
  return DECIDE_VERSION;
}

export function getCallsVersion(): string {
  return CALLS_VERSION;
}

export function getLimitsVersion(): string {
  return LIMITS_VERSION;
}

export function getComputerVersion(): string {
  return COMPUTER_VERSION;
}

export function getSimVersion(): string {
  return SIM_VERSION;
}

export function getVaultVersion(): string {
  return VAULT_VERSION;
}

export function getCheckVersion(): string {
  return CHECK_VERSION;
}

/** Display only: the skills installer byte-compares each file, so an edited
 *  body lands without a bump. Bump when a skill is added or removed. */
export function getSkillsVersion(): string {
  return SKILLS_VERSION;
}

export function getPrVersion(): string {
  return PR_VERSION;
}

export function getModsVersion(): string {
  return MODS_VERSION;
}
