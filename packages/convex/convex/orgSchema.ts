import { defineTable } from "convex/server";
import { v } from "convex/values";
import { orgChangeReplyValidator, orgLogSubjectValidator } from "./lib/orgLogValidators";
import { roleIconValidator } from "./lib/roleIconValidator";

// The organization: roles, their history, the org log, proposals, and roles
// hired from a template. In their own module so schema.ts stays under its line
// cap; schema.ts spreads them where they used to stand.
export const orgTables = {
  // ── Org roles ───────────────────────────────────────────────────────────────
  // A named seat in the reporting structure with a scope (docs/architecture/
  // org-roles.md S2). Sessions and other roles report to it through
  // `conversations.org_role_id` and `reports_to`; the person behind it is
  // `host_user_id`. No standing session yet: `anchor_id` is reserved for the
  // one that gets provisioned later. Access is the anchor rule (lib/orgAccess):
  // scope_type/team_id/scope_user_id carry the ACCESS boundary exactly as
  // anchors do, so there is no `workspace` key on this table.
  org_roles: defineTable({
    short_id: v.string(), // "or-N" from counters.nextShortId
    scope_type: v.union(v.literal("team"), v.literal("user")),
    // Exactly one of these is set, matching scope_type.
    team_id: v.optional(v.id("teams")), // routing AND the membership grant
    scope_user_id: v.optional(v.id("users")), // the personal owner
    host_user_id: v.id("users"), // creator; would host the role's session
    name: v.string(), // the role TITLE, e.g. "Head of Growth" (org-staffing.md S30)
    handle: v.string(), // unique inside the boundary; [a-z0-9-]{2,32}
    // The handles a rename took away, oldest first: a change, proposal or
    // reference written before the rename still finds the role through them
    // (orgInit.roleByRef), while a role holding the handle now always wins.
    previous_handles: v.optional(v.array(v.string())),
    // The person like name the role wears (S30), chosen by a person; absent
    // rows wear the character name of their face (shared/contracts/
    // orgIdentity.roleIdentity). Every surface reads the name through it.
    given_name: v.optional(v.string()),
    // Set on an Executive Assistant, the person's right hand (S30): what it reaches.
    // Its row's boundary (scope_type) is ACCESS; `reach` is what its brief and
    // routine look across. A global assistant lives in the person's own boundary;
    // a team's reach in a personal boundary is a person's own assistant for one
    // team. An assistant names no scope and owns no work.
    assistant: v.optional(v.union(
      v.object({ reach: v.literal("global") }),
      v.object({ reach: v.literal("team"), team_id: v.id("teams") }),
    )),
    // What `migrations:renameHeadOfPeople` changed on this row (S30), so the
    // run is reversible: the handle and name before, and the trigger titles
    // it rewrote. Cleared by the reverse run.
    renamed_from: v.optional(v.object({
      handle: v.string(),
      name: v.string(),
      charter: v.optional(v.string()),
      // The charter doc's content before the run rewrote it (the doc is what
      // the agent reads; the row's charter is its first draft).
      charter_doc: v.optional(v.string()),
      // The personal root converted into the person's global Executive Assistant:
      // the review routine it had (cancelled) and the routine it got (armed).
      converted: v.optional(v.boolean()),
      review_trigger_id: v.optional(v.id("agent_tasks")),
      routine_trigger_id: v.optional(v.id("agent_tasks")),
      at: v.number(),
    })),
    // Scope is opt in (org-staffing.md S26): empty arrays name no area, and
    // the role owns no work. Only the Head of People with empty arrays covers
    // the whole workspace (isWholeWorkspaceRole, shared/contracts/orgLead.ts).
    scope: v.object({
      project_ids: v.array(v.id("projects")),
      plan_ids: v.array(v.id("plans")),
    }),
    reports_to: v.union(
      v.object({ kind: v.literal("user"), user_id: v.id("users") }),
      v.object({ kind: v.literal("role"), role_id: v.id("org_roles") }),
    ),
    // Everyone else the role reports to, each a full manager equal to
    // `reports_to` (docs/architecture/org-people.md P3). `reports_to` is only
    // the line the chart draws it on; routing reads all of them through
    // shared/contracts/orgLead.roleManagers. Written with reports_to by
    // orgRoles.performSetRoleManagers.
    also_reports_to: v.optional(v.array(v.union(
      v.object({ kind: v.literal("user"), user_id: v.id("users") }),
      v.object({ kind: v.literal("role"), role_id: v.id("org_roles") }),
    ))),
    status: v.union(v.literal("active"), v.literal("paused"), v.literal("retired")),
    anchor_id: v.optional(v.id("anchors")), // reserved: the standing session
    // Chat channels whose lines ride the role's wake frame (agent-channels.md
    // C1/C2 pull mode). Edited by orgChannels.follow/unfollow.
    follow_channel_ids: v.optional(v.array(v.id("chat_channels"))),
    // Consecutive company reviews at which the role was flagged overloaded
    // (org-staffing.md S2 STABILITY.split_after_breaches); orgProposals.create
    // in review mode writes it, org.health reads it as `breaches`.
    overload_streak: v.optional(v.number()),
    // When the streak last ticked: one tick per review window, so a proposal
    // withdrawn and reposted inside the week does not count as two reviews.
    overload_streak_at: v.optional(v.number()),
    // ── Standing agent (org-roles-standing.md T1 to T4) ──
    // The two documents the seat is run from: the charter (humans own it) and
    // the brief (the role owns it; its first line is the standing session's
    // thread state).
    charter_doc_id: v.optional(v.id("docs")),
    brief_doc_id: v.optional(v.id("docs")),
    // What the role may do on its own. understand: read and report; decide:
    // answer decisions inside its grants; direct: start hands within caps.
    // Changes are human only.
    trust: v.optional(v.union(v.literal("understand"), v.literal("decide"), v.literal("direct"))),
    caps: v.optional(v.object({
      // Daily limits, each set only by a person; absent is no limit.
      hands_per_day: v.optional(v.number()),
      wakes_per_day: v.optional(v.number()),
      tokens_per_day: v.optional(v.number()),
      // Open card decisions the line may hold before it admits another cause
      // (the-line-end-to-end.md LE6); unset reads as DEFAULT_LINE_CARDS_CAP.
      cards: v.optional(v.number()),
      // The line's start switch (learning-loop.md LL5): true while the line of
      // the project this role leads starts problems on its own, up to `cards`
      // at a time. Unset reads as off (shared/contracts/roleAutonomy.lineStartsOn).
      line_on: v.optional(v.boolean()),
    })),
    // What a person lets the role do OUTSIDE codecast (org-hire.md H4): spend
    // on an account, publish to destinations, write into a project, connect a
    // service, each with a limit and an expiry. Independent of trust, which is
    // authority inside codecast. Human only, like trust and caps.
    authority: v.optional(v.array(v.object({
      id: v.string(),
      kind: v.union(v.literal("spend"), v.literal("publish"), v.literal("write"), v.literal("connect")),
      label: v.string(),
      scope: v.optional(v.string()),
      limit: v.optional(v.object({ usd_per_month: v.optional(v.number()), usd_per_day: v.optional(v.number()), per_day: v.optional(v.number()) })),
      granted_by: v.id("users"),
      granted_at: v.number(),
      expires_at: v.optional(v.number()),
      template_instance_id: v.optional(v.id("org_template_instances")),
      decision_id: v.optional(v.string()),
    }))),
    // Today's spend against the caps; `day` is the UTC date the counts belong
    // to, so a stale row resets itself on the first write of a new day.
    counters: v.optional(v.object({
      day: v.string(),
      hands: v.number(),
      wakes: v.number(),
      tokens: v.number(),
      // Merges the line made today (the-line.md L12), read against the
      // role's merge authority limit (per_day).
      merges: v.optional(v.number()),
      // Deploys the role asked for today (deploys.md DP4), read against its
      // deploy authority limit (per_day).
      deploys: v.optional(v.number()),
    })),
    // When the role last read its brief from its own session (orgRoles
    // .markBriefRead): `cast brief` shows what changed since (org-staffing.md S25).
    checked_at: v.optional(v.number()),
    // The area watch (org-staffing.md S29, orgWatch.ts): the area's status as
    // the last pass read it, since when it has read so, how many passes in a
    // row, and the status the Head of People was last told about, so a change
    // that lasts reaches the Head of People once per episode.
    area_watch: v.optional(v.object({
      status: v.string(),
      since: v.number(),
      passes: v.number(),
      told: v.optional(v.string()),
      told_at: v.optional(v.number()),
    })),
    // On the Head of People's row: the projects with work and no owner it was
    // told about, by project id, so each is told once until it gains an owner.
    unowned_told: v.optional(v.array(v.object({ id: v.string(), since: v.number() }))),
    // The standing agent retired when this seat was filled with a fresh
    // session (org-staffing.md S16): its thread is kept and linked from the
    // role page, so a workspace never ends with two root agents.
    previous_standing_conversation_id: v.optional(v.id("conversations")),
    // The agent the line's review station runs on for this role (the-line.md
    // L3): must differ from the role's own agent, checked when the line starts.
    review_backend: v.optional(v.string()),
    // The workflow this scope's tasks run on (the-line.md L2); absent = the
    // shipped "line" template. Human only, logged like a scope edit.
    line_workflow_slug: v.optional(v.string()),
    // The line's merge step (the-line.md L12): on, an approved task's branch
    // is merged into the default branch when its checks pass, under the
    // role's `merge` authority grant and its daily limit. Off (absent) unless
    // a person turns it on for this line. Human only, logged like the line.
    line_merge: v.optional(v.boolean()),
    // The merge step on the measured rate (regret.md R7): while set, the line
    // merges only while its regret-free rate holds `bar` (0..1) over at least
    // `min` finished changes; the daily limit still applies. Absent: the count
    // alone decides. Human only, set with the switch.
    line_merge_rate: v.optional(v.object({ bar: v.number(), min: v.number(), set_by: v.id("users"), set_at: v.number() })),
    // Leeway to hire: on, a role's proposal of a new role under itself is
    // brought online at once, with no lead or person approving it
    // (orgProposals.routeHire). Off (absent or false) unless a person turns it on.
    // Human only, logged like the line's merge step.
    hires_freely: v.optional(v.boolean()),
    // Containment (scopes-and-feed.md F1): on, every role reporting to this
    // one keeps its scope inside this role's, and a scope edit, a move or an
    // undo that breaks that is refused. Off (absent) unless a person turns it
    // on: the org is open by default (2026-10-22). Read through
    // shared/contracts/orgLead keepsReportsInside.
    keeps_reports_inside: v.optional(v.boolean()),
    // Knowledge handoff when an area moves (org-staffing.md S32). On the
    // RECEIVING role: which role it succeeded for which project or plan, so
    // its page says where its lines came from.
    succeeded: v.optional(v.array(v.object({
      project_id: v.optional(v.id("projects")),
      plan_id: v.optional(v.id("plans")),
      from_role_id: v.id("org_roles"),
      from_handle: v.string(),
      from_name: v.string(),
      at: v.number(),
      // How many standing lines came over with it, and when the outgoing
      // role handed over what the lines did not say (cast role handoff).
      lines: v.number(),
      handed_at: v.optional(v.number()),
    }))),
    // On the OUTGOING role: the handoff in flight. The role's standing
    // session has a trigger to hand each receiver what is not in the lines;
    // a retire that moved the area waits for it until `deadline`, then
    // decommissions anyway (orgHandoff.sweep).
    handing_over: v.optional(v.object({
      reason: v.union(v.literal("retire"), v.literal("split"), v.literal("scope")),
      started_at: v.number(),
      deadline: v.number(),
      by: v.id("users"),
      trigger_id: v.optional(v.id("agent_tasks")),
      receivers: v.array(v.object({
        role_id: v.id("org_roles"),
        handle: v.string(),
        project_ids: v.array(v.id("projects")),
        plan_ids: v.array(v.id("plans")),
        done_at: v.optional(v.number()),
      })),
      // Set when a retire waits on this handoff: how the person asked for
      // the standing session to be treated when it completes.
      retire: v.optional(v.object({ standing_session: v.optional(v.union(v.literal("keep"), v.literal("retire"))) })),
    })),
    // On a RETIRED role with sessions still filed under it (orgRelease.ts): who
    // retired it, whether its area falls back to another role, the org log entry
    // the pages join, and when the last page ran. Absent once all are released.
    releasing: v.optional(v.object({
      by: v.id("users"),
      fall_back: v.optional(v.boolean()),
      batch: v.optional(v.id("org_change_batches")),
      // A redo whose own pages move sessions first: the release waits for them.
      after: v.optional(v.id("org_change_batches")),
      at: v.number(),
    })),
    // People who report to the role (org-roles-run-work.md R6): the role keeps
    // their goals in its brief, reads their sessions against those goals at
    // every wake, and tells them once a day at most when a high goal stalls.
    // Edited from the role's Settings tab or `cast role reports`; a person may
    // add or remove themself, an admin of the role anyone in its boundary.
    reports_user_ids: v.optional(v.array(v.id("users"))),
    // The UTC day a stalled goal notice last went to each reporting person
    // (keyed by user id), so a person hears about a stall once a day at most.
    goal_notices: v.optional(v.record(v.string(), v.string())),
    // The last time the failover sweep acted on this role's standing session
    // (roleFailover.ts): it moved it off a host that went quiet or unhealthy
    // with work waiting, or found no always-on host to move it to. The role
    // page draws this as the owner's line, with Move back while `from` is set
    // and the session still sits on `to`. Cleared by a move back.
    failover: v.optional(v.object({
      at: v.number(),
      reason: v.union(v.literal("offline"), v.literal("below_floor"), v.literal("freezing"), v.literal("pane_refused")),
      owner_user_id: v.id("users"),
      from: v.object({ device_id: v.string(), label: v.string(), user_id: v.id("users") }),
      // Absent when no always-on host could take it.
      to: v.optional(v.object({ device_id: v.string(), label: v.string(), user_id: v.id("users") })),
      // The move changed the account it runs and bills under.
      cross_user: v.optional(v.boolean()),
      // Why the session may not leave its host, when a hold on that machine is what kept it there.
      stays: v.optional(v.string()),
      // Nothing moved because the role stays put; `idle` until work waits,
      // which is when the owner is told; `next` is where Move now would go.
      kept: v.optional(v.boolean()),
      idle: v.optional(v.boolean()),
      // Too old, and why the machine can't update itself; absent when it can.
      update_blocked: v.optional(v.string()),
      next: v.optional(v.object({ device_id: v.string(), label: v.string(), user_id: v.id("users") })),
    })),
    // When the failover sweep last moved this role's standing session. It stays
    // when `failover` is cleared, so the pause between two moves also holds
    // after a move back by hand.
    failover_moved_at: v.optional(v.number()),
    // On, the failover sweep never moves this role's standing session, for
    // any reason; a person still can. Off (absent) unless a person turns it on.
    stays_put: v.optional(v.boolean()),
    // The standing session's last moves, newest first (lib/seatPlace.ts): when,
    // from where to where, and why. The newest one also times the sweep's
    // pause, beside failover_moved_at, so a person's move starts its own hour.
    moves: v.optional(v.array(v.object({
      at: v.number(),
      from: v.object({ device_id: v.string(), label: v.string() }),
      to: v.object({ device_id: v.string(), label: v.string() }),
      reason: v.optional(v.union(v.literal("offline"), v.literal("below_floor"), v.literal("freezing"), v.literal("pane_refused"))),
      why: v.optional(v.string()),
      by: v.optional(v.id("users")),
    }))),
    // When the hourly sweep first saw each goal in the brief (orgGoals.goalKey
    // to a time). A role rewrites its brief at every wake, so the brief's own
    // age says nothing about how long a goal has sat with nothing matched.
    goal_first_seen: v.optional(v.record(v.string(), v.number())),
    // Standing or program (org-staffing.md S10). A program ends with a plan,
    // a project or a date; when the end comes org.health raises program_ended
    // and the next review proposes what `then` says. Absent = undeclared.
    tenure: v.optional(v.union(
      v.object({ kind: v.literal("standing") }),
      v.object({
        kind: v.literal("program"),
        ends: v.union(v.object({ plan: v.id("plans") }), v.object({ project: v.id("projects") }), v.object({ date: v.number() })),
        then: v.union(v.literal("retire"), v.literal("review")),
      }),
    )),
    // The face (org-staffing.md S13): a key from shared/contracts/orgAvatars;
    // absent rows draw the default for their handle.
    avatar: v.optional(v.string()),
    // The practical face (S13, shared/contracts/roleIcon): a drawn icon of
    // what the role looks after, as validated shapes. Every role wears both
    // faces; each viewer's setting picks one. Absent until drawn (the hire
    // schedules roleIcons.generateForRole); readers fall back to the monogram.
    icon: v.optional(roleIconValidator),
    // The contact sheet the generator drew the icon on (the icon beside its
    // siblings at sidebar sizes, both themes); absent for a hand-drawn icon.
    icon_preview_id: v.optional(v.id("_storage")),
    created_by: v.id("users"),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_team", ["team_id"])
    .index("by_scope_user", ["scope_user_id"])
    .index("by_team_handle", ["team_id", "handle"])
    .index("by_scope_user_handle", ["scope_user_id", "handle"])
    // Every team's @release, for a CLI release telling other teams (teamCliFloor.tellOtherTeams).
    .index("by_handle", ["handle"])
    .index("by_short_id", ["short_id"]),

  // The audit trail of a role's scope (docs/architecture/scopes-and-feed.md
  // F1): scope edits are human only, and every one lands here as a
  // task_history style row until the charter becomes a doc. old/new carry the
  // scope as JSON so a reader can diff what a person added or removed.
  // A role's tokens today, one row per conversation that works for it
  // (lib/orgCaps roleTokensToday): each session's transcript writes only its
  // own row, so they never conflict with a spawn reading the role.
  org_role_tokens: defineTable({
    role_id: v.id("org_roles"),
    conversation_id: v.id("conversations"),
    day: v.string(),
    tokens: v.number(),
  })
    .index("by_conversation_day", ["conversation_id", "day"])
    .index("by_role_day", ["role_id", "day"]),

  org_role_history: defineTable({
    role_id: v.id("org_roles"),
    user_id: v.optional(v.id("users")),
    actor_type: v.union(v.literal("user"), v.literal("agent"), v.literal("system")),
    action: v.string(),
    field: v.optional(v.string()),
    old_value: v.optional(v.string()),
    new_value: v.optional(v.string()),
    created_at: v.number(),
  }).index("by_role", ["role_id", "created_at"]),

  // The org log (docs/architecture/org-staffing.md S21): what changed the
  // organization, append only, written inside the transaction that changed
  // it (lib/orgChangeLog). A batch is what a person did in one gesture (an
  // accepted ask, one Settings save, one drag on the chart) and is the entry
  // History shows; an accept all runs over several transactions, so the batch
  // is a row of its own that outlives a mutation. The shapes are
  // @codecast/shared/contracts/orgChange.
  // `workspace` is the ACCESS key (lib/access): the boundary of the roles the
  // change touched, `team:<id>` or `user:<id>`, written once. `team_id` is
  // ROUTING only. `user_id` is the person who made the change.
  org_change_batches: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    workspace: v.string(),
    door: v.union(v.literal("proposal"), v.literal("settings"), v.literal("chart"), v.literal("project_page"), v.literal("initiative"), v.literal("cli"), v.literal("history")),
    gesture: v.union(v.literal("accept_ask"), v.literal("accept_all"), v.literal("accept_change"), v.literal("reply"), v.literal("save"), v.literal("drag"), v.literal("command"), v.literal("undo"), v.literal("redo")),
    // The proposal and the ask the gesture accepted, when there was one.
    proposal: v.optional(v.object({ id: v.id("org_proposals"), short_id: v.string(), title: v.optional(v.string()) })),
    ask: v.optional(v.object({ index: v.number(), title: v.string() })),
    // What a caller names a gesture by when it spans transactions (accept all).
    key: v.optional(v.string()),
    // The highest row seq, the row count and the kinds inside, kept as rows
    // land so the list never reads the rows.
    seq: v.number(),
    row_count: v.number(),
    kinds: v.record(v.string(), v.number()),
    role_ids: v.array(v.string()),
    lead_row_id: v.optional(v.id("org_changes")),
    // Undo is a new batch, never an erasure: the undo names what it undoes,
    // and the original is stamped with who undid it.
    undoes: v.optional(v.id("org_change_batches")),
    undone_by: v.optional(v.object({ batch: v.id("org_change_batches"), user_id: v.id("users"), at: v.number() })),
    // On an undo or redo with pages still to take back (orgChanges.undoPages):
    // who asked, the page rows left, the sessions of a page an older row already
    // put back, the roles whose release goes on after the pages, and when the
    // last one ran. Absent once done.
    undoing: v.optional(v.object({ by: v.id("users"), rows: v.array(v.id("org_changes")), redo: v.boolean(), placed: v.optional(v.array(v.object({ row: v.id("org_changes"), ids: v.array(v.string()) }))), release: v.optional(v.array(v.id("org_roles"))), at: v.number() })),
    // On an undo of a retire that had not finished, the first time or in a redo:
    // the roles that still held sessions. Those never left, so they are the next
    // redo's to release (orgRelease.ts).
    unreleased: v.optional(v.array(v.object({ role: v.id("org_roles"), fall_back: v.optional(v.boolean()) }))),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_workspace", ["workspace", "created_at"])
    .index("by_workspace_seq", ["workspace", "seq"])
    .index("by_undoing", ["undoing.at"])
    .index("by_key", ["workspace", "key"]),

  org_changes: defineTable({
    batch: v.id("org_change_batches"),
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    workspace: v.string(),
    seq: v.number(), // rising per workspace
    kind: v.string(), // OrgLogKind
    subject: orgLogSubjectValidator,
    // OrgLogFields, OrgLogEffects: typed in the contract, the fields that
    // moved and what the change did beyond its subject. Never a sentence.
    before: v.any(),
    after: v.any(),
    effects: v.any(),
    writes: v.optional(v.array(v.object({ table: v.string(), id: v.string(), before: v.any(), after: v.any() }))),
    labels: v.record(v.string(), v.string()),
    role_ids: v.array(v.string()),
    undoes: v.optional(v.id("org_changes")),
    undone_by: v.optional(v.id("org_changes")),
    created_at: v.number(),
  })
    .index("by_batch", ["batch", "seq"])
    .index("by_workspace_seq", ["workspace", "seq"])
    .index("by_subject", ["subject.id", "seq"]),

  // Staffing proposals (docs/architecture/org-staffing.md S4): a structured
  // set of changes to the chart, authored by an agent (the head of people, an
  // analyzer run) or a person, decided change by change. Access is the anchor
  // rule (lib/orgAccess): team_id / scope_user_id carry the boundary and
  // created_by is the host. Resolves when every change is applied or skipped.
  org_proposals: defineTable({
    short_id: v.string(), // "op-N" from counters.nextShortId
    // Set by an org reset: the proposal belongs to an org that was cleared,
    // so no list returns it and a fresh review starts without it.
    archived_at: v.optional(v.number()),
    team_id: v.optional(v.id("teams")),
    scope_user_id: v.optional(v.id("users")),
    // Who proposed: a role's standing session, an ordinary session, or a
    // person. `id` is the org_roles / conversations / users id as a string.
    author: v.object({ kind: v.union(v.literal("role"), v.literal("session"), v.literal("user")), id: v.string() }),
    created_by: v.id("users"), // the account the author runs under; the host for access
    title: v.string(),
    summary_md: v.string(),
    mode: v.union(v.literal("init"), v.literal("review"), v.literal("request")),
    status: v.union(v.literal("open"), v.literal("resolved"), v.literal("withdrawn")),
    evidence_doc_id: v.optional(v.id("docs")),
    // The advisory decision that put the proposal in the addressed person's queue.
    decision_id: v.optional(v.id("session_decisions")),
    // Supersession (org-staffing.md S4): a newer review names the proposal it
    // replaces at create; the older row is stamped back. Both stay open until
    // a person withdraws the older one (the human gate), so the pane can say
    // "Replaced by op-6" instead of leaving two open proposals with no signal.
    supersedes: v.optional(v.id("org_proposals")),
    superseded_by: v.optional(v.id("org_proposals")),
    // When the author applied its own changes as it posted them, because a
    // person let it start work on its own (session filings, a free hire): the
    // card then says the author did it, and no person answered.
    applied_by_author: v.optional(v.number()),
    // The conversation a person talks to about this proposal (org-staffing.md
    // S18): the session that posted it, or the standing session of the role
    // that did. Unset for a proposal a person posted: there is no agent to
    // talk to. Rows from before the field derive it from `author` on read.
    thread_conversation_id: v.optional(v.id("conversations")),
    // The revision journal (S18): one entry per change a revise removed,
    // amended or added, in order, so the page can show the conversation's
    // effect on the list. `line` is the change as it reads after the op,
    // `was` the line an amend replaced.
    revisions: v.optional(v.array(v.object({
      op: v.union(v.literal("removed"), v.literal("amended"), v.literal("added")),
      seq: v.number(),
      at: v.number(),
      by: v.object({ kind: v.union(v.literal("role"), v.literal("session"), v.literal("user")), id: v.string() }),
      line: v.string(),
      was: v.optional(v.string()),
      note: v.optional(v.string()),
    }))),
    // The asks (org-staffing.md S19): what the proposal asks of the person,
    // each with the changes folded inside it, by seq. Written by the author
    // at create and checked as a partition of the changes; a row without
    // them derives them on read (resolveOrgAsks).
    asks: v.optional(v.array(v.object({ title: v.string(), why: v.string(), effect: v.string(), seqs: v.array(v.number()) }))),
    // The person's words on the whole proposal (S39): a reply's note that
    // names no change, kept here so the ledger's closing row says it after
    // the send, on a reload and on another device. The latest such note wins.
    reply: v.optional(orgChangeReplyValidator),
    created_at: v.number(),
    updated_at: v.number(),
    resolved_at: v.optional(v.number()),
  })
    .index("by_team", ["team_id"])
    .index("by_scope_user", ["scope_user_id"])
    .index("by_short_id", ["short_id"]),

  org_proposal_changes: defineTable({
    proposal_id: v.id("org_proposals"),
    seq: v.number(),
    // An OrgChange (@codecast/shared/contracts/orgProposal): validated at
    // create, stored as it was written so an edit is a diff against it.
    change: v.any(),
    rationale: v.string(),
    evidence: v.array(v.object({ label: v.string(), href: v.optional(v.string()) })),
    expected_effect: v.optional(v.string()),
    risk: v.optional(v.string()),
    // proposed → accepted → applied | failed, or proposed → skipped. accepted
    // is momentary: the accept applies in the same mutation.
    // `removed`: the author took it back with a revise (S18); the row stays
    // so the page can show it struck through, and no count includes it.
    status: v.union(v.literal("proposed"), v.literal("accepted"), v.literal("skipped"), v.literal("applied"), v.literal("failed"), v.literal("removed")),
    // What the last revise did to this row (S18): removed, amended (then
    // `before` is the change as it read) or added, with the author's note.
    revision: v.optional(v.object({
      kind: v.union(v.literal("removed"), v.literal("amended"), v.literal("added")),
      note: v.string(),
      at: v.number(),
      before: v.optional(v.any()),
    })),
    // The person's edits to the change (an object patch over its keys).
    edits: v.optional(v.any()),
    decided_by: v.optional(v.id("users")),
    decided_at: v.optional(v.number()),
    applied_note: v.optional(v.string()),
    applied_at: v.optional(v.number()),
    // What the accept moved (S39), an OrgAppliedDiffRow per log row the apply
    // wrote: its typed before and after, cut to the fields a card draws.
    // Absent on a row accepted before the field, on a skip, on a failed or
    // no-op apply and on a limit.
    applied_diff: v.optional(v.array(v.object({
      kind: v.string(), // OrgLogKind
      subject: orgLogSubjectValidator,
      before: v.any(),
      after: v.any(),
      added: v.optional(v.object({ milestones: v.optional(v.array(v.string())), questions: v.optional(v.array(v.string())), decisions: v.optional(v.array(v.string())), sources: v.optional(v.array(v.string())) })),
      labels: v.record(v.string(), v.string()),
      batch: v.optional(v.string()),
    }))),
    // The person's answer to this change (orgChangeReplyValidator). Shown
    // while `at` is later than the row's last revision; an amend makes the
    // row answerable again.
    reply: v.optional(orgChangeReplyValidator),
    // The author's answer to a question on this change (`cast org revise
    // --answer`). The card shows it under the person's words it came after.
    answer: v.optional(v.object({ text: v.string(), at: v.number() })),
  }).index("by_proposal", ["proposal_id", "seq"]),

  // ── Roles hired from a template (docs/architecture/org-hire.md W8) ──
  // A template is a role a person can hire more than once: the folder is its
  // release, this row is what the catalog and the hire form read. `workspace`
  // is the ACCESS key (lib/access): the publishing workspace's key, or the
  // positive value "codecast" for a template every workspace may hire. An
  // absent or unknown key grants nothing.
  org_templates: defineTable({
    template_id: v.string(), // the manifest's slug, unique per publisher
    workspace: v.string(),
    name: v.string(),
    description: v.string(),
    avatar: v.optional(v.string()),
    latest: v.object({ version: v.string(), digest: v.string() }),
    // Oldest first. Same version with another digest is refused at publish.
    releases: v.array(v.object({
      version: v.string(),
      digest: v.string(),
      status: v.union(v.literal("draft"), v.literal("canary"), v.literal("stable")),
      changelog: v.optional(v.string()),
      storage_id: v.optional(v.id("_storage")), // the release snapshot, for install from the record
      manifest: v.any(), // this release's validated manifest; an instance reads its pinned one
      published_at: v.number(),
      published_by: v.id("users"),
      // What it changes against the release before it (orgTemplateRelease.classifyRelease),
      // written at publish; older rows have none and get it computed on read.
      class: v.optional(v.union(v.literal("content"), v.literal("structure"), v.literal("authority"))),
      changes: v.optional(v.any()),
      // Withdrawn by its publisher: never offered to a hire or an update; instances on it are offered the fallback.
      yanked: v.optional(v.object({ reason: v.string(), at: v.number(), by: v.id("users") })),
    })),
    // Hidden from every catalog by its publisher; its instances keep running.
    retired: v.optional(v.object({ at: v.number(), by: v.id("users"), reason: v.optional(v.string()) })),
    // The latest release's validated manifest (orgTemplateManifest.OrgTemplate),
    // so the hire form renders inputs, authority and setup without the folder.
    manifest: v.any(),
    // Where lessons for this template are filed as tasks (H9).
    review_project_id: v.optional(v.id("projects")),
    created_by: v.id("users"),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_workspace", ["workspace"])
    .index("by_template_id", ["template_id"]),

  // One hire of a template on one project. The receipt on the host stays the
  // local pin; this row is the record the web reads and an upgrade walks.
  // `instance_key` is the receipt's UUID, so the host step upserts by it.
  org_template_instances: defineTable({
    instance_key: v.string(),
    instance: v.string(), // the slug a person chose
    workspace: v.string(), // ACCESS key of the hiring workspace
    template_id: v.string(),
    version: v.string(),
    digest: v.string(),
    project_id: v.id("projects"),
    role_id: v.optional(v.id("org_roles")),
    host: v.optional(v.object({ machine: v.string(), dir: v.string(), device_id: v.optional(v.string()) })),
    phase: v.union(v.literal("awaiting_host"), v.literal("ready"), v.literal("upgrading"), v.literal("retired")),
    update_policy: v.union(v.literal("manual"), v.literal("canary"), v.literal("stable")),
    // An accepted upgrade change (H9) waits here for the host step (bind --to).
    pending_upgrade: v.optional(v.object({ to: v.string(), digest: v.string(), accepted_at: v.number(), accepted_by: v.id("users") })),
    // When the row took the release it is pinned to: a canary's runs count from here (H12).
    version_at: v.optional(v.number()),
    // The learning pass's cursor (H12): when this instance was last read, and
    // the structural signals already taught, so one stall teaches once.
    learning: v.optional(v.object({ at: v.number(), seen: v.array(v.string()) })),
    // The host step asked for from the web (H3): the daemon command that runs
    // bind on the machine holding the checkout. The role page reads its outcome.
    bind_request: v.optional(v.object({ command_id: v.id("daemon_commands"), device_id: v.string(), device_label: v.string(), requested_at: v.number(), requested_by: v.id("users") })),
    config: v.optional(v.record(v.string(), v.string())), // hire answers; never a secret
    // Secret inputs bound on a host: which machine, and the hash of the path.
    bindings: v.optional(v.record(v.string(), v.object({ host: v.string(), path_hash: v.string(), bound_at: v.number() }))),
    ledgers: v.optional(v.record(v.string(), v.object({ taskId: v.string(), shortId: v.string() }))),
    // The routines' triggers on the host's receipt, so the role page can show and activate them (H8).
    routines: v.optional(v.record(v.string(), v.object({ triggerId: v.optional(v.string()), external: v.optional(v.boolean()), retired: v.optional(v.boolean()) }))),
    // The instance's own record (orgTemplateState): written by the role with
    // sources a person can open, read by readiness and the role page.
    evidence: v.optional(v.record(v.string(), v.object({ status: v.union(v.literal("pass"), v.literal("fail")), observed_at: v.number(), source: v.string(), detail: v.optional(v.record(v.string(), v.string())) }))),
    scoreboard: v.optional(v.record(v.string(), v.object({ value: v.string(), observed_at: v.number(), source: v.string() }))),
    setup: v.optional(v.record(v.string(), v.object({ status: v.union(v.literal("open"), v.literal("done"), v.literal("skipped")), done_at: v.optional(v.number()), evidence: v.optional(v.string()) }))),
    // Each setup item's title, price and how-to guide with the instance's
    // values filled in, rendered by the host at bind (it holds the release and
    // the paths): what the role page shows under a setup step.
    setup_text: v.optional(v.record(v.string(), v.object({ title: v.string(), price: v.optional(v.string()), guide: v.optional(v.string()), needs: v.optional(v.array(v.string())) }))),
    created_by: v.id("users"),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_instance_key", ["instance_key"])
    .index("by_workspace", ["workspace"])
    .index("by_role", ["role_id"])
    .index("by_template", ["template_id"]),

  // A lesson an instance sends to its template's publisher (H9). It carries
  // the PUBLISHER's access key: the hiring workspace writes it and afterwards
  // sees only its status, never the publisher's workspace.
  org_template_lessons: defineTable({
    template_id: v.string(),
    workspace: v.string(), // ACCESS key of the publisher, or "codecast"
    from_workspace: v.string(),
    instance_key: v.string(),
    release: v.object({ version: v.string(), digest: v.string() }),
    body: v.string(),
    evidence: v.array(v.object({ label: v.string(), href: v.string() })),
    status: v.union(v.literal("open"), v.literal("accepted"), v.literal("declined"), v.literal("released")),
    released_in: v.optional(v.string()),
    task_id: v.optional(v.id("tasks")),
    // Who wrote it: the role itself (H9), or the learning pass (H12), whose
    // lessons passed the leak check and say what they are about in the
    // template's own ids. Absent on rows written before the pass existed.
    source: v.optional(v.union(v.literal("role"), v.literal("learning"))),
    kind: v.optional(v.union(v.literal("redirect"), v.literal("setup"), v.literal("routine"), v.literal("evidence"), v.literal("rule"))),
    about: v.optional(v.string()),
    created_by: v.id("users"),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_template_status", ["template_id", "status"])
    .index("by_instance", ["instance_key"]),

  // A workspace's choice to let Codecast learn from its template roles (H12).
  // `workspace` is the ACCESS key of the workspace that chose; no row, or
  // `enabled: false`, means its sessions are never read by a learning pass.
  org_template_learning: defineTable({
    workspace: v.string(),
    enabled: v.boolean(),
    changed_by: v.id("users"),
    changed_at: v.number(),
  }).index("by_workspace", ["workspace"]),

  // Large git-diff blobs split off the conversations hot doc. The conversations
  // row is read+patched on every message sync (addMessages) and returned by list
  // queries; keeping multi-MB diffs there inflated every read/write and worsened
  // OCC contention. These are written once at session creation (and on fork) and
  // read only on-demand by getConversationGitDiff.
};
