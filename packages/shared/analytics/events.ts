// Every product event codecast sends, declared once.
//
// Why a catalog (ct-49565): `track(event: string, props: Record<string, unknown>)`
// accepted anything, so a typo minted a PostHog event nobody queries, a renamed
// property split a funnel in half without a word, and any object at a call site
// could carry user text — a prompt, a path, an email — into the analytics store.
// The declaration below is both the compile time signature every call site gets
// and the runtime rules the track boundary enforces. Anything that fails is
// dropped whole, never sent with the bad part stripped.
//
// Adding an event: add it here, with the narrowest spec that is true (an enum
// over a free string, a cap on every string). Web, mobile, Convex and the web
// server all validate against this one file, so a funnel that spans surfaces
// cannot disagree with itself about property names.

import { defineCatalog, type EventName, type EventProps } from "@platform/analytics/catalog";

/** Where the events with a `platform` super property say they came from. */
const SURFACE = { type: "string", values: ["web", "desktop", "mobile"] } as const;
const COUNT = { type: "number" } as const;
/** A UI location label: a hand-written constant at the call site, never user text. */
const LOCATION = { type: "string", max: 64 } as const;

/** Keyboard shortcuts that change data or move work. Clicks reach PostHog by
 *  autocapture, keys never do, so without this a session killed by a chord left
 *  no trace of who killed it (jx7970z, 2026-10-06). Navigation keys stay out:
 *  they are most of the volume and none of the forensics. */
export const TRACKED_SHORTCUTS = [
  "session.close", "session.stash", "session.dim", "session.deferAdvance", "session.dormantAdvance",
  "session.snooze", "session.pin", "session.markUnread", "session.moveToBucket", "session.rename",
  "ui.undo", "ui.redo", "msg.fork", "conv.favorite",
] as const;

export const CODECAST_EVENTS = defineCatalog({
  // Install and activation funnel (client).
  install_command_copied: {
    location: LOCATION,
    platform: { type: "string", values: ["unix", "windows"] },
    with_token: { type: "boolean" },
  },
  install_script_viewed: {
    location: LOCATION,
    platform: { type: "string", values: ["unix", "windows"] },
  },
  desktop_download_clicked: { location: LOCATION },
  ios_app_clicked: { location: LOCATION },
  // The desktop app setting up the CLI and daemon itself, behind one click.
  desktop_setup_started: { location: LOCATION },
  desktop_setup_finished: {
    ok: { type: "boolean" },
    error: { type: "string", values: ["invalid_token", "unsupported_platform", "installer_failed", "threw"], optional: true },
  },
  // The way in for people who do not write code (the hosted assistant's
  // /welcome), from the marketing page or signup.
  assistant_path_clicked: { location: LOCATION },
  // The empty inbox's first run: which start a person with no machine chose.
  first_run_start_chosen: { start: { type: "string", values: ["assistant", "machine", "cast_machine"] } },
  // The landing page tour film: a start, and each jump to a chapter.
  landing_tour_started: { chapter: COUNT },
  landing_tour_chapter: { chapter: COUNT, from: { type: "string", values: ["chapter_list", "section_link"] } },
  // A click on a "Request early access" mail link, by what was asked for.
  early_access_requested: { what: { type: "string", values: ["team", "org"] }, location: LOCATION },

  // Install and activation funnel (web server, personless).
  // `source` is the channel an install link was handed out on (codecast.sh/i/<source>):
  // a lowercase slug from the URL, so a terminal install that never loads the site
  // still says which post, listing or sponsor sent it.
  install_script_downloaded: {
    script: { type: "string", values: ["sh", "ps1"] },
    source: { type: "string", max: 32, optional: true },
  },
  desktop_dmg_downloaded: { version: { type: "string", max: 32 } },

  // One model call for a session overview (Convex sessionNarrativeWriter), on the
  // session's owner. Tokens and model rather than dollars, so a price can be
  // corrected later. `estimated`: the API reported no usage.
  session_overview_model_call: {
    kind: { type: "string", values: ["notes", "overview"] },
    model: { type: "string", max: 48 },
    ok: { type: "boolean" },
    estimated: { type: "boolean" },
    // Why it gave no answer.
    error: { type: "string", max: 120, optional: true },
    input_tokens: COUNT,
    output_tokens: COUNT,
  },

  // The weekly card (convex weeklyCards.ts): built (Convex, by the person or the
  // Monday sweep), published and shared (client), and its public page opened
  // by a person (web server, personless). Footer clicks arrive as
  // utm_source=scorecard visits and /i/scorecard installs.
  weekly_card_generated: {
    which: { type: "string", values: ["last", "current"] },
    trigger: { type: "string", values: ["manual", "monday"] },
  },
  weekly_card_published: { show_projects: { type: "boolean" }, show_tokens: { type: "boolean" } },
  weekly_card_share_pressed: { target: { type: "string", values: ["copy", "x", "bluesky", "reddit"] } },
  weekly_card_viewed: {},

  // How late scheduled jobs start (convex jobLag.ts, every two minutes, personless): the last probe's delay, or how
  // long the one still waiting has waited so far.
  scheduled_job_lag: { seconds: COUNT, waiting: { type: "boolean" } },
  // Copies to machines kept for their records, since a daemon's last beat (convex lib/recordsCopies.ts, personless):
  // sign-ins renewed there, other copies refused, and copies refused because the reservation could not be read. A beat
  // whose answer was lost counts twice, and an event the service did not take in time is missing.
  records_machine_copies: { renewed: COUNT, refused: COUNT, unread: COUNT },

  // Install and activation funnel (Convex, identified by users._id).
  phone_panel_opened: { source: { type: "string", values: ["setup", "notifications", "settings", "agent_features"] } },
  phone_pairing_started: {},
  phone_paired: {},
  setup_token_generated: {},
  cli_authed: { method: { type: "string", values: ["browser", "setup_token"] } },
  cli_daemon_connected: {
    cli_version: { type: "string", max: 32 },
    cli_platform: { type: "string", max: 32 },
  },
  first_session_synced: {
    agent_type: {
      type: "string",
      values: ["claude_code", "codex", "cursor", "gemini", "opencode", "pi", "grok", "muse", "antigravity"],
    },
  },

  // Triage onboarding tour.
  nux_tour_opened: {},
  nux_tour_step: { step: COUNT },
  nux_tour_finished: { step: COUNT },
  nux_tour_skipped: { step: COUNT },

  // Tours (web/tours): `tour` is a registry id, never user text.
  tour_started: { tour: { type: "string", max: 32 }, replay: { type: "boolean" } },
  tour_finished: { tour: { type: "string", max: 32 }, step: COUNT },
  tour_skipped: { tour: { type: "string", max: 32 }, step: COUNT },

  // A tracked keyboard shortcut ran its action (TRACKED_SHORTCUTS).
  shortcut_used: { action: { type: "string", values: TRACKED_SHORTCUTS } },

  // Tips.
  tip_seen: { tip_id: { type: "string", max: 64 }, type: { type: "string", max: 16, optional: true } },
  tip_dismissed: { tip_id: { type: "string", max: 64 }, type: { type: "string", max: 16, optional: true } },
  tip_completed: { tip_id: { type: "string", max: 64 }, type: { type: "string", max: 16, optional: true } },
  inline_tip_dismissed: { tip_id: { type: "string", max: 64 } },
  tips_level_changed: { level: { type: "string", values: ["all", "subtle", "none"] } },

  // Sync log health.
  synclog_apply: { direct: COUNT, refetch: COUNT, ratio: COUNT },

  // A desktop app process died: a window's renderer or a helper such as the
  // GPU process. The only record that leaves the machine when a window goes
  // blank. `window` is a role or a route's first segment, never a URL.
  desktop_process_gone: {
    process: { type: "string", max: 32 },
    reason: { type: "string", max: 32 },
    exit_code: COUNT,
    window: { type: "string", max: 32 },
    visible: { type: "boolean" },
  },
  // The desktop's call window took a press (Start, Join, a talk key) and never
  // answered it. `command` is the press by name, never what it was sent with.
  call_window_silent: { command: { type: "string", max: 32 }, shell: { type: "string", max: 32 } },
  synclog_crawl_healed: { namespace: { type: "string", values: ["tasks", "docs"] }, count: COUNT },

  // Inbox digest compare: does the client's own projection agree with the
  // server's? Counters only — no ids, no titles.
  inbox_digest_heartbeat: {
    scope: { type: "string", max: 32 },
    platform: SURFACE,
    checks: COUNT,
    mismatches: COUNT,
    heals: COUNT,
    heals_missing: COUNT,
    max_payload_age_ms: COUNT,
    disabled: COUNT,
    probes: COUNT,
    skips: { type: "counters", maxKeys: 24 },
  },
  inbox_drift: {
    scope: { type: "string", max: 32 },
    platform: SURFACE,
    missing: COUNT,
    extra: COUNT,
    bucket_deltas: COUNT,
    fold_deltas: COUNT,
    /** Which seats the replica gave its extra rows: rows per window. */
    extra_windows: { type: "counters", maxKeys: 24 },
    payload_age_ms: COUNT,
    epoch: COUNT,
  },
  inbox_drift_persistent: {
    scope: { type: "string", max: 32 },
    platform: SURFACE,
    heals_in_window: COUNT,
    window_ms: COUNT,
  },
  inbox_digest_version_skew: {
    scope: { type: "string", max: 32 },
    platform: SURFACE,
    payload_v: COUNT,
    client_v: COUNT,
  },

  // A huddle's media dropping under a person who never pressed End, and what
  // became of it. `reason` is LiveKit's DisconnectReason name; `ms` is how
  // long the person sat without the room.
  call_media_lost: { reason: { type: "string", max: 32 }, rejoin: { type: "boolean" } },
  call_audio_fault: { fault: { type: "string", max: 16 }, arriving: { type: "boolean" } },
  // What a call sounded like, once, when it ends (web lib/calls/callQuality).
  // `mic` is the KIND of microphone this side talked through, never its name;
  // `bluetooth` means the headphones spent the call in their hands-free mode.
  // `filter` is what cleaned that microphone at the end, and `filter_stalls`
  // how many times Krisp fell behind on the way. Of `heard_s` seconds of other
  // people's voices, `concealed_ms` were made up by the decoder over missing
  // packets, and `rough_beats` of `voice_beats` three-second stretches lost a
  // word or more that way.
  call_audio_quality: {
    seconds: COUNT,
    mic: { type: "string", values: ["bluetooth", "builtin", "other", "none"] },
    filter: { type: "string", values: ["krisp", "browser", "fell_behind"] },
    filter_stalls: COUNT,
    heard_s: COUNT,
    concealed_ms: COUNT,
    rough_beats: COUNT,
    voice_beats: COUNT,
    lost_pct: COUNT,
    jitter_ms: COUNT,
    // Why a person was not heard, when nothing else says: beats a voice arrived
    // and decoded to nothing while its person talked (`soundless`), beats it
    // arrived at a player whose clock stood still (`stopped`), and, of the beats
    // this side's own microphone was open, those that sent any sound.
    soundless_beats: COUNT,
    stopped_beats: COUNT,
    mic_open_beats: COUNT,
    mic_sound_beats: COUNT,
  },
  // This side's own microphone not reaching the room while it reads open
  // (web lib/calls/remoteAudio): `ended`, the sender holds a capture that has
  // stopped; `stalled`, a live capture whose packets stopped moving; `paused`,
  // the device stopped delivering and LiveKit let go of the sender. `repaired`
  // is whether the next beat found it sending again.
  call_mic_send_fault: {
    fault: { type: "string", values: ["ended", "stalled", "paused"] },
    mic: { type: "string", values: ["bluetooth", "builtin", "other", "none"] },
    filter: { type: "string", values: ["krisp", "browser", "fell_behind"] },
    filter_stalls: COUNT,
    repaired: { type: "boolean" },
  },
  // Krisp would not come off the microphone cleanly. `step` is what threw,
  // `error` the DOMException or Error name.
  call_noise_filter_error: { step: { type: "string", max: 16 }, error: { type: "string", max: 32 } },
  // Why a seated huddle has or lacks a live transcript (web lib/calls/scribeTrace,
  // ct-116041): the seat this window took (`upgraded`: a listening seat its
  // person then joined on purpose), each change of the auto-scribe's
  // verdict with what it was made from, and what each automatic ask came to.
  // `error` is an error class name, never its message.
  call_scribe_seat: {
    room: { type: "string", values: ["dm", "channel", "session", "other"] },
    how: { type: "string", values: ["joined", "rejoined", "upgraded"] },
    deliberate: { type: "boolean" },
  },
  call_scribe_decision: {
    room: { type: "string", values: ["dm", "channel", "session", "other"] },
    verdict: { type: "string", values: ["start", "yield", "stop", "hold"] },
    deliberate: { type: "boolean" },
    roster: COUNT,
    live: { type: "string", values: ["loading", "none", "open", "mine", "other"] },
    me: { type: "boolean" },
    scribe_active: { type: "boolean" },
    transcribe_off: { type: "boolean" },
    lapsed: { type: "boolean" },
  },
  call_scribe_ask: {
    room: { type: "string", values: ["dm", "channel", "session", "other"] },
    outcome: { type: "string", values: ["scribe", "not_scribe", "error", "no_convex", "no_room", "other_room", "in_flight"] },
    error: { type: "string", max: 32, optional: true },
  },
  // A running scribe found a voice with no recognizer on its live track.
  call_scribe_repair: {
    room: { type: "string", values: ["dm", "channel", "session", "other"] },
    who: { type: "string", values: ["me", "other"] },
  },
  call_rejoined: { attempts: COUNT, ms: COUNT },
  call_rejoin_failed: { attempts: COUNT, ms: COUNT },
});

export type CodecastEventName = EventName<typeof CODECAST_EVENTS>;
export type CodecastEventProps<N extends CodecastEventName> = EventProps<(typeof CODECAST_EVENTS)[N]>;

/**
 * The env var that turns codecast telemetry off on a node surface, alongside
 * the standard DO_NOT_TRACK and the CI variables.
 */
export const TELEMETRY_DISABLED_VAR = "CODECAST_TELEMETRY_DISABLED";
