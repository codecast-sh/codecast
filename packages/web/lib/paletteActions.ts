import { isArtifactDocType } from "@codecast/shared/artifacts";
import type { ComponentType } from "react";
import { DEFAULT_IDENTITY_PREFS, sessionIdentity, type IdentityPrefs } from "./sessionIdentity";
import { cleanTitle } from "./conversationProcessor";
import { Archive, ArrowRightLeft, Bell, ListRestart, MailOpen, Smartphone, Target, Users, ArrowUp, Bot, CircleDot, Clock, Copy, CornerDownRight, Cpu, FolderKanban, ExternalLink, SunDim, FileText, Folder, Forward, GitBranch, Link, Moon, Pencil, Pin, PinOff, Play, RefreshCw, Square, Star, Tag, Trash2, User, CalendarDays, Plus, Smile, MessageSquare, Headphones, ArrowRight, Hourglass, Link2, X } from "lucide-react";
import { getShortcutsForAction, inputGuardBypass, isEditableTarget, matchShortcut, type ShortcutAction } from "../shortcuts/registry";
import { canControlModel } from "./modelSwitch";
import { canMoveSessionToMachine, sessionMoveVerbs } from "./sessionControl";
import { sessionVerbAccess } from "./sessionVerbAccess";
import { isSessionKilled, isSessionSetAside } from "./sessionRetirement";
import { isTriggerEditable } from "./triggerEditable";
import { runNowOffered } from "../components/triggerTasks";
import { entityRoute, isOrgObjectKind, objectHref, personRefOf } from "./entityLinks";

/** The entities a route or a collection names (paletteTarget). */
export type PaletteEntityType = "session" | "task" | "doc" | "plan" | "project" | "trigger";
/** Plus the company's objects the palette opens on the Org screen: a goal, a
 *  role, and a "person", a teammate, whose row is a PalettePerson built where
 *  the palette drills into them (CommandPalette), never read from a collection. */
export type PaletteTargetType = PaletteEntityType | "initiative" | "role" | "person" | "decision" | "change";

/** A teammate as a palette target: the roster member plus the facts its
 *  verbs branch on, read live while the palette is drilled into them. */
export type PalettePerson = {
  _id: string;
  name: string;
  /** The roster row: its github_username names their address (personRefOf). */
  member: any;
  online: boolean;
  following: boolean;
  /** The session they have open, as the row the palette opens: a stub
   *  carrying the id until the inbox row (or a fetched one) is known. */
  session: { _id: string; title?: string } | null;
};
export type PaletteAction = {
  key: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  hotkey?: string;
  shortcutAction?: ShortcutAction;
};

/** Where a palette object opens. A goal, project, role or person opens its
 *  sheet on the Org screen (objectHref); a project's board is its own verb
 *  ("Open the board"). */
export function paletteObjectPath(type: PaletteTargetType, target: any): string {
  if (type === "person") return objectHref("person", personRefOf({ _id: target._id, github_username: target.member?.github_username ?? target.github_username }));
  if (isOrgObjectKind(type)) return objectHref(type, target.short_id || target._id);
  if (type === "decision") return `/decisions/${target.short_id || target._id}`;
  if (type === "change") return entityRoute("change", target.short_id || target._id)!;
  const route = { session: "conversation", task: "tasks", doc: "docs", plan: "plans", trigger: "triggers" }[type];
  return `/${route}/${target._id}`;
}

/** A row already wearing a character, for the verb's wording. Reads the row
 *  alone: "Change" on a row that only has a face because of the workspace
 *  switch is still honest. */
function isPersonified(target: { _id: string; character_avatar?: string | null; character_name?: string | null; standing_role_id?: string | null; role?: unknown }): boolean {
  return sessionIdentity(target as never).kind !== "plain";
}

/** `prefs` are the viewer's: with characters off no verb gives a session one. `sessionPinned` is the lookup the press
 *  itself reads (lib/sessionPins), so the label names what it will do: a selection goes the way its first row goes. */
export function paletteActions(type: PaletteTargetType | null, targets: any[], userId?: string, chatOn = false, prefs: IdentityPrefs = DEFAULT_IDENTITY_PREFS, sessionPinned?: (id: string) => boolean): PaletteAction[] {
  const target = targets[0];
  if (!type || !target) return [];
  // A decision selection's verbs are DecisionPalette's own.
  if (type === "decision") return [];
  const single = targets.length === 1;
  const row = (key: string, label: string, icon: PaletteAction["icon"], hotkey?: string, shortcutAction?: ShortcutAction): PaletteAction => ({ key, label, icon, hotkey: shortcutAction ? undefined : hotkey, shortcutAction });
  // A teammate: where they are first (follow), then the ways to reach them,
  // then their place in the org. The huddle row's word is live call state, so the
  // palette renders it from its own hook (PersonHuddleItem) and it has no
  // hotkey here.
  if (type === "person") {
    const p = target as PalettePerson;
    return [
      ...(p.following ? [row("person_follow", "Stop following", ArrowRight, "f")]
        : p.online ? [row("person_follow", p.session ? `Follow · ${p.session.title ? cleanTitle(p.session.title) : "a session"}` : "Follow", ArrowRight, "f")] : []),
      ...(chatOn ? [row("person_message", "Message", MessageSquare, "m")] : []),
      row("person_huddle", "Huddle", Headphones),
      row("open", "Open", User, "o"),
      row("newtab", "Open in new tab", ExternalLink, "n"),
      row("copylink", "Copy link", Link, "c"),
    ];
  }
  const common = single ? [
    row("open", "Open", ExternalLink, "o"),
    row("newtab", "Open in new tab", ExternalLink, "n"),
    row("copy", `Copy ${type === "initiative" ? "goal" : type} ID`, Copy, "i"),
    row("copylink", "Copy link", Link, "c", type === "session" ? "conv.copyLink" : undefined),
    ...(chatOn ? [row("forward", "Send to chat…", Forward, "h")] : []),
  ] : [];
  if (type === "session") {
    // A selection offers what every session in it allows.
    const access = targets.map((t) => sessionVerbAccess(t, t, userId));
    const own = access.every((a) => a.triage);
    const control = access.every((a) => a.control);
    if (!access.every((a) => a.annotate)) return common;
    // Verbs that read one conversation (agent, model, rename, parent, branch,
    // files) only show for one row; the rest act on every target.
    const n = targets.length;
    const many = (one: string, several: string) => (single ? one : several.replace("#", String(n)));
    // The same move verbs the session control menu offers (none for a hosted
    // assistant conversation), and Move to machine only where one runs it.
    const verbs = sessionMoveVerbs(target.agent_type, target.session_id, target.model);
    const noun = "session";
    const nouns = "sessions";
    const pinned = sessionPinned ? sessionPinned(target._id) : !!target.is_pinned;
    return [
      ...(single && control ? [
        ...(verbs.includes("switch") ? [row("agent_switch", "Switch agent…", Bot, "a")] : []),
        ...(verbs.includes("fork") ? [row("agent_fork", `Fork ${noun} as…`, GitBranch, "f")] : []),
        ...(verbs.includes("handoff") ? [row("agent_handoff", "Hand off to…", ArrowRightLeft, "t")] : []),
        ...(canControlModel(target.agent_type, target.session_id, target.model) ? [row("model", "Change model & effort…", Cpu, "m")] : []),
      ] : []),
      // The name is shared by everyone who works with the session, so a teammate may change it too.
      ...(single ? [row("rename", `Rename ${noun}…`, Pencil, "r", "session.rename")] : []),
      // Personifying is opt in, so the verb names what it does for a row that
      // has no character yet (session-characters.md S2).
      ...(control && prefs.characters ? [row("character", isPersonified(target) ? many("Change character…", `Change character for # ${nouns}…`) : many("Give it a character…", `Give # ${nouns} characters…`), Smile, "y")] : []),
      row("session_pin", pinned ? many(`Unpin ${noun}`, `Unpin # ${nouns}`) : many(`Pin ${noun}`, `Pin # ${nouns}`), pinned ? PinOff : Pin, "p", "session.pin"),
      ...(control ? [row("session_favorite", target.is_favorite ? many("Remove from favorites", "Remove # from favorites") : many("Add to favorites", "Add # to favorites"), Star, "v", "conv.favorite")] : []),
      row("session_unread", many("Mark unread", "Mark # unread"), MailOpen, undefined, "session.markUnread"),
      row("bucket", many(`Label ${noun}…`, `Label # ${nouns}…`), Tag, "l", "session.moveToBucket"),
      ...(control && targets.every((t) => canMoveSessionToMachine(t.agent_type)) ? [row("device", many("Move to machine…", `Move # ${nouns} to machine…`), ArrowRightLeft, "w")] : []),
      ...(single ? [
        ...(own ? [
          row("session_phone", "Hand off to phone", Smartphone),
          row("session_workspace", "Move to workspace…", Users),
          row("session_priority", "Move to priority…", Target),
        ] : []),
        row("session_notify", "Notifications…", Bell),
        row("session_recap", "Since you looked…", ListRestart),
      ] : []),
      ...(own ? [
        ...(!isSessionKilled(target) ? [row("snooze", many(`Snooze ${noun}…`, `Snooze # ${nouns}…`), Clock, "z", "session.snooze")] : []),
        ...(target.inbox_snoozed_until ? [row("session_unsnooze", "Move to Needs You now", RefreshCw, "u")] : []),
        ...(isSessionSetAside(target) ? [row("session_restore", many(`Restore ${noun} to inbox`, `Restore # ${nouns} to inbox`), RefreshCw, "u")] : [
          row("session_stash", many(`Hide ${noun}`, `Hide # ${nouns}`), Archive, "s", "session.stash"),
          row("session_dim", many(`Dim ${noun}`, `Dim # ${nouns}`), SunDim, "b", "session.dim"),
          row("session_defer", many(`Defer ${noun}`, `Defer # ${nouns}`), Clock, "d", "session.deferAdvance"),
          row("session_dormant", "Sleep: a machine wakes it", Moon, "z", "session.dormantAdvance"),
          row("session_needs_input", "Mark needs you", CircleDot, "g"),
        ]),
        ...(!isSessionKilled(target) ? [row("session_kill", many("Done", `Done with # ${nouns}`), X, undefined, "session.close")] : []),
        ...(!target.persistent ? [row("session_delete", many(`Delete ${noun}…`, `Delete # ${nouns}…`), Trash2, "x")] : []),
      ] : []),
      ...(single && target.parent_conversation_id ? [row("session_parent", "View parent conversation", GitBranch)] : []),
      ...(single && target.git_branch ? [row("session_branch", "Copy branch name", GitBranch)] : []),
      ...(single && control && (target.project_path || target.git_root) ? [row("session_files", "Open project files", Folder)] : []),
      ...common,
    ];
  }
  if (type === "task") return [
    row("status", "Change status…", CircleDot, "s", "task.status"),
    row("priority", "Set priority…", ArrowUp, "p", "task.priority"),
    row("labels", "Edit labels…", Tag, "l", "task.labels"),
    row("assign", "Assign to…", User, "a", "task.assign"),
    row("project", "Move to project…", Folder, "j"),
    row("parent", "Set parent…", CornerDownRight, "t"),
    row("blocker", "Add blocker…", Hourglass, "b"),
    row("related", "Link related task…", Link2, "k"),
    ...(targets.some(t => t.parent_id) ? [row("remove_parent", "Remove parent", CornerDownRight)] : []),
    row("agent_run", "Start agent run…", Bot, "g"),
    ...(single ? [row("rename", "Rename task…", Pencil, "r")] : []),
    ...common,
    row("drop", "Drop task", Trash2, "x"),
  ];
  if (type === "doc") return [
    // A board, sheet or dashboard holds elements, not markdown: it never changes type.
    ...(targets.some((t) => isArtifactDocType(t.doc_type)) ? [] : [row("type", "Change type…", FileText, "t", "doc.type")]),
    row("labels", "Edit labels…", Tag, "l", "doc.labels"),
    ...(single ? [row("rename", "Rename document…", Pencil, "r"), row("pin", target.pinned ? "Unstar document" : "Star document", Star, "p")] : []),
    ...common,
    row("archive", "Archive document", Archive, "x"),
  ];
  if (type === "plan") return [
    row("plan_status", "Change status…", CircleDot, "s"),
    row("rename", "Rename plan…", Pencil, "r"),
    row("create_task", "Add task to plan…", Plus, "t"),
    ...common,
  ];
  // A goal and a role open their sheet, a change its page; their verbs live there.
  if (type === "initiative" || type === "role" || type === "change") return common;
  if (type === "project") return [
    row("project_board", "Open the board", FolderKanban, "b"),
    row("project_status", "Change status…", CircleDot, "s"),
    row("rename", "Rename project…", Pencil, "r"),
    row("deadline", "Set target date…", CalendarDays, "d"),
    ...(target.target_date ? [row("clear_deadline", "Clear target date", CalendarDays)] : []),
    row("create_task", "Add task to project…", Plus, "t"),
    row("create_plan", "Add plan to project…", Plus, "p"),
    row("create_doc", "Add document to project…", Plus, "f"),
    ...common,
  ];
  const armed = ["scheduled", "paused", "running"].includes(target.status);
  return [
    ...(armed ? [
      ...(runNowOffered(target) ? [row("trigger_runNow", "Run trigger now", Play, "r")] : []),
      target.status === "paused" ? row("trigger_resume", "Resume trigger", Play, "p") : row("trigger_pause", "Pause trigger", Square, "p"),
      row("trigger_cancel", "Cancel trigger…", Trash2, "x"),
    ] : [row("trigger_reactivate", "Reactivate trigger", RefreshCw, "r")]),
    ...(isTriggerEditable(target.status) ? [row("trigger_edit", "Edit prompt & cadence…", Pencil, "e")] : []),
    row("trigger_duplicate", "Duplicate trigger…", Copy, "d"),
    row("trigger_prompt", "Copy prompt", Copy, "m"),
    ...(!armed ? [row("trigger_delete", "Delete trigger…", Trash2, "x")] : []),
    ...common,
  ];
}

export function paletteDigitIndex(event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; isComposing?: boolean }, count: number): number {
  if (event.isComposing || event.altKey || event.shiftKey || (!event.metaKey && !event.ctrlKey) || !/^[1-9]$/.test(event.key)) return -1;
  const index = Number(event.key) - 1;
  return index < count ? index : -1;
}

export function paletteActionForKey(event: KeyboardEvent, actions: PaletteAction[]): PaletteAction | undefined {
  if (event.isComposing || event.defaultPrevented) return;
  const target = event.target as HTMLElement | null;
  return actions.find(action => {
    if (action.shortcutAction) {
      return getShortcutsForAction(action.shortcutAction).some(def =>
        matchShortcut(event, def) && (!isEditableTarget(target) || inputGuardBypass(def, target)),
      );
    }
    return event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey
      && !!action.hotkey && event.code === `Key${action.hotkey.toUpperCase()}`;
  });
}

const PALETTE_MATCH = 1;
// A row whose text starts with the query, which for a command is its label:
// typing a command's name ranks it above session and entity hits, which all
// score a flat PALETTE_MATCH, so Enter runs the command the person named.
const PALETTE_LABEL_HIT = 1.5;
// A row whose label (or an alias) is exactly the query: above one it only starts.
const PALETTE_LABEL_EXACT = 1.6;
// Every query word found in the row's label, in any order ("task new" names
// "New task"): below a label that starts with the query, above a keyword hit.
const PALETTE_LABEL_WORDS = 1.25;
const PALETTE_COMPOSE = 0.1;
// A found object (channel, teammate, goal, role, project, task, doc, plan)
// whose name is exactly the query: above every conversation row and every
// partial title hit, so typing a channel's or a doc's name opens it, still
// under a command the query names (PALETTE_LABEL_WORDS).
const PALETTE_NAME_EXACT = 0.24;
// A to-do, note or routine whose title holds the query ranks above one found
// only in its words further in, and one whose title starts with it above
// both. Both stay under a command the query names (PALETTE_LABEL_WORDS).
// Conversation rows (`__search__`, `__recent__`) arrive ranked already, by the
// server's relevance and by rankSessions, which weigh the title along with
// recency and standing; re-sorting them by title shape here sank a session
// from an hour ago under every older one whose title merely began with the
// query, so they score flat and keep their order.
const PALETTE_TITLE_WORDS = 0.1;
const PALETTE_TITLE_START = 0.15;
// The rows after every hit, in this order: "N more in Everything", then
// "Open full search", then asking the assistant (PALETTE_COMPOSE).
const PALETTE_MORE = 0.2;
const PALETTE_FULL_SEARCH = 0.15;
export const PALETTE_TAIL_MORE = "__more__";
/** A row listed because the query is its kind's word ("routines" lists the
 *  routines, lib/universalSearch kindOfQuery): ranked as a title hit, above a
 *  conversation found only in a message snippet. */
export const PALETTE_KIND = "__kind__";
export const PALETTE_TAIL_SEARCH = "__search__page";
/** A goal, role or project row. The company's objects are few and curated,
 *  so one ranks a little above a session or task whose title matches the
 *  query as well (PALETTE_ORG_LIFT), still under a command the query names. */
export const PALETTE_ORG = "__org__";
const PALETTE_ORG_LIFT = 0.08;
/** An Ops item that needs a person now (alerting, regressed, spiking):
 *  lifted like a company object above a session or task whose title matches
 *  as well, since it is the live thing the query most likely means. */
export const PALETTE_LIVE = "__live__";

/** Between a row's label and its keywords in a cmdk value (paletteValue). */
const LABEL_END = "\u2063";
/** Between a row's label and each name it also answers to (paletteValue). */
const ALIAS_SEP = "\u2062";

/** A row's cmdk value: the label it renders, any other names it answers to,
 *  and then its keywords. paletteItemScore ranks a hit in a name above a hit in the
 *  keywords. */
export function paletteValue(label: string | readonly string[], keywords = ""): string {
  return `${typeof label === "string" ? label : label.join(ALIAS_SEP)}${LABEL_END} ${keywords}`;
}

/** A found object's cmdk value: its row prefix, the names it answers to in
 *  full (a role's name and its `@handle`), then any other words it is found
 *  by. paletteItemScore lifts the row when the query is one of the names. */
export function paletteNamedValue(prefix: string, names: string | readonly (string | undefined | null)[], keywords = ""): string {
  const list = (typeof names === "string" ? [names] : names).filter((n): n is string => !!n);
  return `${prefix} ${list.join(ALIAS_SEP)}${LABEL_END} ${keywords}`;
}

/** A leading `#` or `@` is how a channel or a handle is written; the name
 *  is the same without it. */
function bareName(text: string): string {
  return text.trim().replace(/^[#@]/, "");
}

/** The query is this name in full, a `#` or `@` before either aside. */
export function paletteNameIs(name: string | undefined | null, search: string): boolean {
  const needle = bareName(search.toLowerCase());
  return !!needle && !!name && bareName(name.toLowerCase()) === needle;
}

/** The query is one of the row's names (paletteNamedValue). */
function nameExact(value: string, search: string): boolean {
  return parsedValue(value).title.split(ALIAS_SEP).some((name) => paletteNameIs(name, search));
}

/** A Pages row's cmdk value: its label and its aliases (the
 *  Org row answers to Goals, Team, Roadmap, the pages it replaced). */
export function palettePageValue({ page, label }: { page: { keywords: string; aliases?: readonly string[] }; label: string }): string {
  return paletteValue([label, ...(page.aliases ?? [])], page.keywords);
}

/** How much a found row's title matches the query: its title is the text
 *  after the row's prefix up to the label end (paletteValue), or the whole
 *  text when the row has none. */
function titleHit(value: string, search: string): number {
  const needle = search.trim().toLowerCase();
  if (!needle) return 0;
  const title = parsedValue(value).title;
  if (title.startsWith(needle)) return PALETTE_TITLE_START;
  return hasEveryWord(title, needle.split(/\s+/)) ? PALETTE_TITLE_WORDS : 0;
}

// cmdk scores every mounted row on every key, and a row's value rarely
// changes, so each value is cut up and lowered once. Bounded: a long session
// of searching mints new values, and the oldest are dropped.
type ParsedValue = { title: string; hay: string; label: string | null; names: string[] };
const _parsed = new Map<string, ParsedValue>();
function parsedValue(value: string): ParsedValue {
  let hit = _parsed.get(value);
  if (hit) return hit;
  const text = value.slice(value.indexOf("__", 2) + 2).trimStart();
  const end = text.search(/\u2063|\|\|\|/);
  const idx = value.indexOf("|||");
  const hay = (idx >= 0 ? value.slice(0, idx) : value).toLowerCase();
  const labelEnd = hay.indexOf(LABEL_END);
  const label = labelEnd >= 0 ? hay.slice(0, labelEnd) : null;
  hit = { title: (end >= 0 ? text.slice(0, end) : text).toLowerCase(), hay, label, names: label !== null ? label.split(ALIAS_SEP) : [hay] };
  if (_parsed.size >= 5000) _parsed.delete(_parsed.keys().next().value!);
  _parsed.set(value, hit);
  return hit;
}

/** Every word of the query appears somewhere in the text, in any order. */
function hasEveryWord(hay: string, words: string[]): boolean {
  return words.length > 0 && words.every((word) => hay.includes(word));
}

// Session filter completions: a value for a typed operator (`file:` → paths)
// leads, since the operator alone searches nothing; an operator name for a
// word that may just be text (`au` → author:) trails the real matches.
const PALETTE_FILTER_VALUE = 2;
const PALETTE_FILTER_NAME = 0.5;

/** cmdk filter score: 0 hides, higher ranks first within a group. cmdk
 *  1.1.1 keeps groups in the order they mount (its group sort looks a group
 *  up by an id it never writes), so the palette orders its groups itself. A
 *  row that creates from the typed query (`__compose__`) must score below a
 *  real match. Scoring it with matches puts
 *  "Files: New note" at the top and Enter creates a note instead of opening
 *  the hit. */
export function paletteItemScore(value: string, search: string): number {
  if (value.startsWith("__compose__")) return PALETTE_COMPOSE;
  if (value.startsWith("__filter__v")) return PALETTE_FILTER_VALUE;
  if (value.startsWith("__filter__o")) return PALETTE_FILTER_NAME;
  if (value.startsWith(PALETTE_TAIL_MORE)) return PALETTE_MORE;
  if (value.startsWith(PALETTE_TAIL_SEARCH)) return PALETTE_FULL_SEARCH;
  const found = value.startsWith(PALETTE_KIND) || value.startsWith(PALETTE_ORG) || value.startsWith(PALETTE_LIVE)
    || value.startsWith("__entity__") || value.startsWith("__chat__") || value.startsWith("__teammate__");
  if (found && nameExact(value, search)) return PALETTE_MATCH + PALETTE_NAME_EXACT;
  if (value.startsWith(PALETTE_KIND)) return PALETTE_MATCH + Math.max(PALETTE_TITLE_WORDS, titleHit(value, search));
  if (value.startsWith(PALETTE_ORG) || value.startsWith(PALETTE_LIVE)) return PALETTE_MATCH + PALETTE_ORG_LIFT + titleHit(value, search);
  if (value.startsWith("__entity__")) return PALETTE_MATCH + titleHit(value, search);
  if (
    value.startsWith("__search__") ||
    value.startsWith("__recent__") ||
    value.startsWith("__chat__") ||
    value.startsWith("__pick__") ||
    value.startsWith("__teammate__")
  ) return PALETTE_MATCH;
  const needle = search.trim().toLowerCase();
  if (!needle) return PALETTE_MATCH;
  const { hay, label, names } = parsedValue(value);
  // The label and each alias are names: one the query spells out in full
  // ranks above one it only starts ("team" is the Org row's Team before it is
  // the start of Team Charts).
  if (names.some((name) => name === needle)) return PALETTE_LABEL_EXACT;
  if (names.some((name) => name.startsWith(needle))) return PALETTE_LABEL_HIT;
  // Each word on its own, so "new task" finds "Create task new todo".
  const words = needle.split(/\s+/);
  if (label !== null && hasEveryWord(label, words)) return PALETTE_LABEL_WORDS;
  return hay.includes(needle) || hasEveryWord(hay, words) ? PALETTE_MATCH : 0;
}
