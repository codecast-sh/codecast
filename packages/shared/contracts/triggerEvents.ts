// The vocabulary of `cast trigger add --on <event>`: one name per thing worth
// waking for, and the filter each name arms.
//
// This lives here because three copies of it had already drifted. The CLI knew
// the derived pull request events and the web did not, the web's label map knew
// a fourth subset, and `pr_merged` armed the raw "pull request closed" webhook,
// which also fires when a pull request is closed WITHOUT merging. Anything that
// offers or renders this choice imports these.
//
// Two kinds of name live here, and the difference is where the filter comes
// from:
//
//   DERIVED — the backend fires the name itself (prShepherd.firePrTrigger and
//   githubWebhooks.fireTrigger), so the filter is just the name. A trigger
//   waits for "the checks went red" instead of decoding a webhook payload.
//
//   RAW — the name stands for a GitHub webhook kind and action, because
//   nothing derives that event. The backend still matches these, which is also
//   what keeps triggers armed before the derived names existed working.

export interface TriggerEventFilter {
  event_type: string;
  action?: string;
}

/** A derived event's filter is its own name. */
const derived = (name: string): TriggerEventFilter => ({ event_type: name });

export const TRIGGER_EVENT_SHORTHANDS: Record<string, TriggerEventFilter> = {
  // ── Derived pull request events ──
  pr_opened: derived("pr_opened"),
  pr_synchronize: derived("pr_synchronize"),
  pr_ready: derived("pr_ready"),
  pr_review_requested: derived("pr_review_requested"),
  pr_review: derived("pr_review"),
  pr_approved: derived("pr_approved"),
  pr_changes_requested: derived("pr_changes_requested"),
  pr_check_failed: derived("pr_check_failed"),
  pr_checks_green: derived("pr_checks_green"),
  pr_behind: derived("pr_behind"),
  pr_conflict: derived("pr_conflict"),
  // Merged and closed are separate names because the backend fires them
  // separately: a pull request closed without merging is not a merge, and a
  // trigger that waits for one should never fire on the other.
  pr_merged: derived("pr_merged"),
  pr_closed: derived("pr_closed"),

  // ── Raw GitHub webhooks ──
  // Nothing derives a review comment or a push, so these name the webhook.
  pr_comment: { event_type: "pull_request_review_comment", action: "created" },
  push: { event_type: "push" },

  // Issue events. Linear and GitHub both normalize into this provider pair
  // before the filter is matched, so one trigger covers an issue wherever it
  // lives (docs/architecture/issue-sync.md S7).
  issue_opened: { event_type: "issues", action: "opened" },
  issue_assigned: { event_type: "issues", action: "assigned" },
  issue_labeled: { event_type: "issues", action: "labeled" },
  issue_closed: { event_type: "issues", action: "closed" },
  issue_commented: { event_type: "issue_comment", action: "created" },

  // ── Derived ingestion events (docs/architecture/external-data.md X4) ──
  // Fired by the group upsert on a transition (ingest.transitionTriggerEvent),
  // narrowed by `source` rather than a repository.
  error_new: derived("error_new"),
  error_regressed: derived("error_regressed"),
  error_spike: derived("error_spike"),
  job_failed: derived("job_failed"),
  check_failed: derived("check_failed"),
  check_recovered: derived("check_recovered"),
  metric_alert: derived("metric_alert"),
  metric_recovered: derived("metric_recovered"),
  deploy: derived("deploy"),

  // ── Derived deploy events (docs/architecture/deploys.md DP13) ──
  // Fired when a deploy (dp-N) of any target goes live or fails, whoever sent
  // it; `source` names the target (backend, web, cli).
  deploy_live: derived("deploy_live"),
  deploy_failed: derived("deploy_failed"),

  // ── Derived red-main events (docs/architecture/main-red.md) ──
  // Fired from CI runs on a repository's default branch: main_red once per
  // culprit (a run still red after one rerun of its failed jobs), main_green
  // when the branch is first green again after it, with the same culprit.
  main_red: derived("main_red"),
  main_green: derived("main_green"),

  // ── Derived call events ──
  // Fired once per call when its record is ready to read: the summary and
  // action items written, or for a call too short to summarize, its words
  // (transcripts.setSummary). Only an owner who may read the call is woken
  // (canReadCall), so a recording or a private huddle reaches only its readers.
  call_ended: derived("call_ended"),

  // ── Derived chat events ──
  // Fired once per line that lands in a team channel, typed here or mirrored
  // in from Slack (chat.postChatMessage). A trigger names the one channel it
  // watches (`channel_id`, checked at save against what its owner can read),
  // and a burst inside the coalescing window is one run that reads them all.
  chat_message: derived("chat_message"),

  // ── Derived page events ──
  // Fired once per write to a published page's state (pageState.ts), from the
  // page or the CLI. A trigger names the one page it watches (`page_id`,
  // checked at save against what its owner can open) and optionally some of
  // its collections; a burst inside the coalescing window is one run.
  page_state: derived("page_state"),

  // ── Derived mail events ──
  // Fired once per new incoming message in the owner's own mail, which Whisk
  // reports server to server (whiskEvents.ts). Only the owner's triggers
  // fire; `from`, `thread` and `lane` narrow them. A run whose session is
  // not private to the owner learns only that mail matched (sd-5121).
  mail: derived("mail"),

  // ── Derived iMessage events ──
  // Fired once per new incoming text in the owner's own Messages, which the
  // daemon on their Mac reports as an envelope with no body (imsgEvents.ts).
  // Only the owner's triggers fire; `from` (a handle) and `chat` (a chat
  // guid) narrow them. A run whose session is not private to the owner
  // learns only that a text matched (sd-5121).
  imessage: derived("imessage"),
};

/**
 * Fired by the backend for a role, never armed by hand: a session that reports
 * to the role needs input (docs/architecture/org-staffing.md S28). It is not a
 * shorthand, because `--on` arms a trigger on any session and only a role's
 * own trigger is ever fired with it.
 */
export const DEPLOY_LIVE_EVENT = "deploy_live";
export const DEPLOY_FAILED_EVENT = "deploy_failed";
export const MAIN_RED_EVENT = "main_red";
export const MAIN_GREEN_EVENT = "main_green";

export const SESSION_NEEDS_INPUT_EVENT = "session_needs_input";

/**
 * Fired by the area watch for the Head of People, never armed by hand
 * (docs/architecture/org-staffing.md S29): an area read stuck or overloaded
 * at two checks in a row, or a project with work has no role looking after it.
 */
export const ORG_AREA_CHANGE_EVENT = "org_area_change";

/** Every name, in the order above, for help text and pickers. */
export const TRIGGER_EVENT_NAMES = Object.keys(TRIGGER_EVENT_SHORTHANDS);

/**
 * What each name means, for a person reading a trigger rather than writing
 * one. Rendered in the web trigger list and detail pages.
 */
export const TRIGGER_EVENT_LABELS: Record<string, string> = {
  pr_opened: "PR opened",
  pr_synchronize: "PR got new commits",
  pr_ready: "PR ready for review",
  pr_review_requested: "review requested",
  pr_review: "PR reviewed",
  pr_approved: "PR approved",
  pr_changes_requested: "changes requested",
  pr_check_failed: "checks went red",
  pr_checks_green: "checks went green",
  pr_behind: "PR fell behind",
  pr_conflict: "PR has conflicts",
  pr_merged: "PR merged",
  pr_closed: "PR closed without merging",
  pr_comment: "PR comment",
  push: "push",
  issue_opened: "issue opened",
  issue_assigned: "issue assigned",
  issue_labeled: "issue labeled",
  issue_closed: "issue closed",
  issue_commented: "issue comment",
  error_new: "new error",
  error_regressed: "error came back",
  error_spike: "error spiked",
  job_failed: "job failed",
  check_failed: "check went red",
  check_recovered: "check recovered",
  metric_alert: "metric crossed its line",
  metric_recovered: "metric back inside its line",
  deploy: "deploy",
  deploy_live: "a deploy went live",
  deploy_failed: "a deploy failed",
  main_red: "main went red",
  main_green: "main green again",
  call_ended: "call ended",
  chat_message: "message in a channel",
  page_state: "page data changed",
  mail: "new mail",
  imessage: "new text",
  [SESSION_NEEDS_INPUT_EVENT]: "a session under the role needs input",
  [ORG_AREA_CHANGE_EVENT]: "an area of the company changed and it lasted",
};

/**
 * The events about one pull request. These are the ones a repository and a
 * pull request number narrow, so the CLI scopes them to the checkout it runs
 * in when the caller does not say otherwise.
 */
export const PR_TRIGGER_EVENTS = TRIGGER_EVENT_NAMES.filter((name) => name.startsWith("pr_"));

export function isPrTriggerEvent(name: string | undefined): boolean {
  return !!name && PR_TRIGGER_EVENTS.includes(name);
}

/**
 * The events a running product reports through a source. These are the ones
 * `--source <name>` narrows, the way a repository narrows the pull request
 * events.
 */
export const INGEST_TRIGGER_EVENTS = [
  "error_new",
  "error_regressed",
  "error_spike",
  "job_failed",
  "check_failed",
  "check_recovered",
  "metric_alert",
  "metric_recovered",
  "deploy",
];

export function isIngestTriggerEvent(name: string | undefined): boolean {
  return !!name && INGEST_TRIGGER_EVENTS.includes(name);
}

/** The events about a team call. No repository or source narrows them. */
export const CALL_TRIGGER_EVENTS = ["call_ended"];

export function isCallTriggerEvent(name: string | undefined): boolean {
  return !!name && CALL_TRIGGER_EVENTS.includes(name);
}

/** The events about a chat channel. A channel narrows them, and must. */
export const CHAT_TRIGGER_EVENTS = ["chat_message"];

export function isChatTriggerEvent(name: string | undefined): boolean {
  return !!name && CHAT_TRIGGER_EVENTS.includes(name);
}

/** The events about a published page's state. A page narrows them, and must. */
export const PAGE_TRIGGER_EVENTS = ["page_state"];

export function isPageTriggerEvent(name: string | undefined): boolean {
  return !!name && PAGE_TRIGGER_EVENTS.includes(name);
}

/** The events about the owner's own mail. `from`, `thread` and `lane` narrow them. */
export const MAIL_TRIGGER_EVENTS = ["mail"];

export function isMailTriggerEvent(name: string | undefined): boolean {
  return !!name && MAIL_TRIGGER_EVENTS.includes(name);
}

/** The events about the owner's own iMessage. `from` and `chat` narrow them. */
export const IMESSAGE_TRIGGER_EVENTS = ["imessage"];

export function isImessageTriggerEvent(name: string | undefined): boolean {
  return !!name && IMESSAGE_TRIGGER_EVENTS.includes(name);
}

/** The person's own data, read only by their own triggers: mail and texts. */
export function isPersonalTriggerEvent(name: string | undefined): boolean {
  return isMailTriggerEvent(name) || isImessageTriggerEvent(name);
}

/**
 * An iMessage handle in the form Messages stores it: E.164 for a phone
 * number (ten digits read as US), lowercase for an email. Anything else is
 * returned trimmed and lowercased, so a filter and an event still compare.
 * The tag Messages puts after a sender it filters (`+15551230001(smsft)`) is
 * dropped: the text is still from that number.
 */
export function canonicalImessageHandle(raw: string): string {
  const s = raw.trim().replace(/(?:\([a-z_]{1,20}\))+$/i, "");
  if (s.includes("@")) return s.toLowerCase();
  const digits = s.replace(/\D/g, "");
  if (s.startsWith("+") && digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return s.toLowerCase();
}

/** What an iMessage event carries for matching. */
export type ImessageMatch = { from_handle: string; chat_guid: string };

/**
 * Whether a trigger's iMessage narrowings admit a text: `from` is a handle
 * (phone or email, compared canonically), `chat` a chat guid (the same on
 * every Mac on one Apple ID). A narrowing the trigger does not set admits
 * everything.
 */
export function imessageFilterAdmits(filter: { from?: string; chat?: string }, text: ImessageMatch): boolean {
  if (filter.from?.trim() && canonicalImessageHandle(filter.from) !== canonicalImessageHandle(text.from_handle)) return false;
  if (filter.chat?.trim() && filter.chat.trim() !== text.chat_guid) return false;
  return true;
}

/**
 * The shorthand a stored filter came from, so a trigger reads back in the same
 * words it was armed with. Falls back to the raw pair for a filter nothing
 * here names, which is what an old trigger armed on a raw webhook looks like.
 */
export function triggerEventShorthand(filter: TriggerEventFilter | undefined): string | undefined {
  if (!filter) return undefined;
  for (const [name, def] of Object.entries(TRIGGER_EVENT_SHORTHANDS)) {
    if (def.event_type === filter.event_type && (def.action ?? undefined) === (filter.action ?? undefined)) {
      return name;
    }
  }
  return filter.action ? `${filter.event_type}:${filter.action}` : filter.event_type;
}

/** The label for a stored filter or a bare name, never blank. */
export function triggerEventLabel(nameOrFilter: string | TriggerEventFilter | undefined): string {
  if (!nameOrFilter) return "event";
  const name = typeof nameOrFilter === "string" ? nameOrFilter : triggerEventShorthand(nameOrFilter);
  if (!name) return "event";
  return TRIGGER_EVENT_LABELS[name] ?? name.replace(/_/g, " ");
}

/** A stored event filter with the narrowings an event can carry. */
export interface TriggerScopeFilter extends TriggerEventFilter {
  repository?: string;
  pr_number?: number;
  source?: string;
  channel_id?: string;
  /** The channel's name, joined in at read time for display; never stored. */
  channel_name?: string;
  page_id?: string;
  collections?: string[];
  /** The page's slug, joined in at read time for display; never stored. */
  page_slug?: string;
  /** Mail narrowings: a sender (address, "@domain" or a word), a thread id, a Whisk lane. */
  from?: string;
  thread?: string;
  lane?: string;
  /** iMessage narrowing: one chat, by its guid ("iMessage;-;+1555…", "iMessage;+;chat123…"). `from` is a handle there. */
  chat?: string;
}

/** What a trigger is watching, in one line, so nobody has to guess its scope. */
export function describeEventScope(filter: TriggerScopeFilter): string {
  const name = triggerEventShorthand(filter) ?? filter.event_type;
  if (isIngestTriggerEvent(filter.event_type)) {
    return `on ${name} from ${filter.source ? `source ${filter.source}` : "every source you can see"}`;
  }
  if (isCallTriggerEvent(filter.event_type)) return `on ${name} for every call you can read`;
  if (isChatTriggerEvent(filter.event_type)) return `on ${name} in ${filter.channel_name ? `#${filter.channel_name}` : "one channel"}`;
  if (isMailTriggerEvent(filter.event_type)) {
    const parts = [filter.from && `from ${filter.from}`, filter.thread && `in thread ${filter.thread}`, filter.lane && `in lane ${filter.lane}`].filter(Boolean);
    return `on ${name} ${parts.length ? parts.join(", ") : "to any of your mailboxes"}`;
  }
  if (isImessageTriggerEvent(filter.event_type)) {
    const parts = [filter.from && `from ${filter.from}`, filter.chat && `in chat ${filter.chat}`].filter(Boolean);
    return `on ${name} ${parts.length ? parts.join(", ") : "to any of your chats"}`;
  }
  if (isPageTriggerEvent(filter.event_type)) {
    const page = filter.page_slug ? `page ${filter.page_slug}` : "one page";
    return `on ${name} in ${page}${filter.collections?.length ? ` (${filter.collections.join(", ")})` : ""}`;
  }
  const where = filter.repository
    ? `${filter.repository}${filter.pr_number ? `#${filter.pr_number}` : ""}`
    : "every repository you can see";
  return `on ${name} in ${where}`;
}

/**
 * The filter a form saves for the event it shows: the event's own filter,
 * keeping the narrowings of the stored one that still apply to it (a source
 * for a source event, a repository for any repository event, a pull request
 * number for a pull request event). A form that offers only the event must not widen a trigger armed
 * from the CLI with --source or --repo when it saves.
 */
export function eventFilterForSave(eventName: string, prior: TriggerScopeFilter | undefined): TriggerScopeFilter | undefined {
  const base = TRIGGER_EVENT_SHORTHANDS[eventName];
  if (!base) return undefined;
  const out: TriggerScopeFilter = { ...base };
  if (prior && isIngestTriggerEvent(eventName) && prior.source) out.source = prior.source;
  if (prior && isChatTriggerEvent(eventName) && prior.channel_id) out.channel_id = prior.channel_id;
  if (prior && isPageTriggerEvent(eventName) && prior.page_id) {
    out.page_id = prior.page_id;
    if (prior.collections?.length) out.collections = prior.collections;
  }
  if (prior && isMailTriggerEvent(eventName)) {
    for (const key of ["from", "thread", "lane"] as const) if (prior[key]) out[key] = prior[key];
  }
  if (prior && isImessageTriggerEvent(eventName)) {
    for (const key of ["from", "chat"] as const) if (prior[key]) out[key] = prior[key];
  }
  // --repo narrows every repository event (push, issue_*, pr_*); --pr only pull requests.
  if (prior && !isIngestTriggerEvent(eventName) && !isCallTriggerEvent(eventName) && !isChatTriggerEvent(eventName) && !isPageTriggerEvent(eventName) && !isPersonalTriggerEvent(eventName) && prior.repository) out.repository = prior.repository;
  if (prior && isPrTriggerEvent(eventName) && prior.pr_number !== undefined) out.pr_number = prior.pr_number;
  return out;
}

/**
 * Why a project may not take a channel as a source, or null when it may. A
 * source copies every line into the project's main session, which is as
 * visible as the project: a team project's is readable by its team. So a team
 * project watches only a public channel of its own team, a personal project
 * (its session is its owner's alone) any channel the owner reads, and no
 * project a community room, where anyone signed in could drive its agent.
 * `workspace` is the project's access key ("team:<id>" | "user:<id>").
 */
export function projectChannelRefusal(
  project: { workspace?: string | null },
  channel: { kind?: string; team_id?: unknown },
): string | null {
  if (channel.kind === "community") return "A project cannot watch a community room";
  const team = project.workspace?.startsWith("team:") ? project.workspace.slice(5) : null;
  if (!team) return null;
  if (String(channel.team_id) !== team) return "A team project watches only its own team's channels";
  if (channel.kind === "private" || channel.kind === "dm") return "A team project cannot watch a private channel: its main session is readable by the whole team";
  return null;
}
