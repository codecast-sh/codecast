# Sessions without memory

A session started without memory reads no other session and leaves nothing for later sessions to find. This page covers the server half: the flag, the refusals and the one rule that keeps such a session out of other agents' view. The daemon's launch settings and the controls on web and phone come in later changes.

It is not a sandbox. The agent runs on the person's machine and can still open old transcripts and notes as files. The switch removes the normal ways in, and any text beside it has to say so.

## NM1. One flag, set at birth

`conversations.no_memory` is set when the session is created and never changed. A new session takes it from the start request (the web's start action, `/cli/spawn`) or from the session it comes from: a parent, a fork or agent switch of it, a spawner, a handoff source. `noMemoryFor` (`convex/lib/noMemoryStart.ts`) is the one function every creation site calls, and `noMemory.guard.test.ts` lists those sites so a new one has to say whether it hands the flag down. A child whose parent is learned only later takes the flag then. A resume, a compaction and a switch to another agent keep the same row, so they keep the flag. Asking for it off never undoes a parent's.

The flag moves nothing about who can see the session. `workspace`, `team_id`, `is_private` and `team_visibility` follow their own rules, and a test compares them with and without the flag.

## NM2. Which session is asking

The CLI's HTTP layer (`cliHttp.ts`) sends two headers on every call, the agent's own session uuid and the conversation id its harness exported (`shared/contracts/memoryCaller.ts`). Both come from the environment the agent handed its shell, so a person's own terminal sends neither. The server resolves them to one of the caller's own sessions (`resolveSearchSelf`) and treats an unresolved claim as no caller.

A call without the headers is not refused: a person's shell, a hook with no session and a CLI older than this change all look the same. The headers say which session is asking, they do not prove it.

## NM3. One gate on the server

`gateMemoryRoutes` (`convex/lib/noMemoryGate.ts`) wraps the router http.ts is made through. A route listed in `MEMORY_ROUTES` (`convex/lib/noMemory.ts`) asks `noMemory.refusal` before its own handler runs, however the route was registered. The decision is `memoryRefusal` (`convex/lib/noMemoryDecide.ts`):

- A session without memory is refused any listing (search, feed, similar, blame, decisions, timeline, the org scope reads, moments, reviews transcript) and any session it names that is not its own family. Its family is itself and the agents it started, found the way search finds a session's workers (`selfFamilyTest`). A child of such a session counts as running without memory even before it has copied the flag.
- Any agent, with or without memory itself, is refused a session that ran without memory. A commit's session trailer still opens the session for the person, and another agent gets the refusal.
- Writes that keep something for later sessions are refused to a session without memory: `decisions/add`, `patterns/add`, and a doc created or updated with `pinned: true` (a project's memory is its pinned docs). Decisions it asks the person to answer (`/cli/decide`) still work.

The refusal is a 403 with `code: "FORBIDDEN"` and `no_memory: true`. Its `error` text says why, and the CLI prints it as it is.

`noMemory.guard.test.ts` loads the router and fails on a `/cli/` route that is in neither `MEMORY_ROUTES` nor `lib/noMemoryRouteList.ts`, so a new route has to choose a side. It also calls every gated route as a session without memory and expects the refusal, which fails a route that bypasses the router.

## NM4. One rule for staying out of memory

`leavesNoMemory` (`convex/lib/noMemory.ts`) is the rule: a session without memory is not offered to an agent that looks through the others. Its users are search and the feed (so also the recent sessions list the SessionStart hook builds), similar and blame, the MCP session cards an outside agent reads, and the project context a session starts with (the pinned docs go, the goal and instructions stay). The guard test lists the files that use it.

What a person sees in the app does not change: their session list, search in the app and opening the session never ask the rule. On the CLI, the rule applies when the call names an agent session (`agent_read`, set from the headers), so a person at a terminal still finds the session.

The rule reads a field the row already holds. It adds no read per session.

## What it does not cover

- A call that names no session (NM2).
- Reads that need no session of their own: the app, the person's own shell, the daemon.
- Routes judged to hand back no other session's words (tasks, plans, pull requests, chat, calls, replays) are listed as open in `lib/noMemoryRouteList.ts`. Move one to `MEMORY_ROUTES` if that turns out wrong.
- Claude Code's own notes and other agents' notes. The daemon's launch settings handle the ones that have a setting.
