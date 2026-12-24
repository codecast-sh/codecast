# Sessions without memory

A session started without memory reads no other session and leaves nothing for later sessions to find. This page covers the server half (the flag, the refusals and the one rule that keeps such a session out of other agents' view) and the daemon half (what every launch of such a session does). The controls on web and phone come in a later change.

It is not a sandbox. The agent runs on the person's machine and can still open old transcripts and notes as files. The switch removes the normal ways in, and any text beside it has to say so.

## NM1. One flag, set at birth

`conversations.no_memory` is set when the session is created and never changed. A new session takes it from the start request (the web's start action, `createQuickSession`, `insertStartedConversation`, `/cli/spawn`) or from the session it comes from: a parent, a fork or agent switch of it, a spawner, a handoff source, the run a workflow station works in. `noMemoryFor` (`convex/lib/searchSelf.ts`) is the one function every creation site calls, and `noMemory.guard.test.ts` lists those sites so a new one has to say whether it hands the flag down. A child whose parent is learned only later takes the flag then, and so does a trigger run that was born with its parent already linked, the first time it is stamped. A resume, a compaction and a switch to another agent keep the same row, so they keep the flag. Asking for it off never undoes a parent's.

A session that was deleted and is restarted from a stale tab is made again from what the tab remembers (its title, folder and agent), and that does not include the flag. It comes back without it.

The flag moves nothing about who can see the session. `workspace`, `team_id`, `is_private` and `team_visibility` follow their own rules, and a test compares them with and without the flag.

## NM2. Which session is asking

The CLI's HTTP layer (`cliHttp.ts`) sends two headers on every call to a `/cli/` path of the person's own server (never to another host or path, such as the public MCP registry), the agent's own session uuid and the conversation id its harness exported (`shared/contracts/memoryCaller.ts`). Both come from the environment the agent handed its shell, so a person's own terminal sends neither, and the daemon, which belongs to no session, drops every variable that names one from its own environment when it starts. The server resolves the headers to one of the caller's own sessions (`resolveSearchSelf`) and treats an unresolved claim as no caller.

A call without the headers is not refused: a person's shell, a hook with no session and a CLI older than this change all look the same. The headers say which session is asking, they do not prove it.

The recent sessions list is for an agent whatever names it. Every stable-context read of the feed says so in its body (`agent_read`), so what the daemon's warmer caches for the next session already leaves out a session without memory.

## NM3. One gate on the server

`gateMemoryRoutes` (`convex/lib/noMemoryGate.ts`) wraps the router http.ts is made through. A route listed in `MEMORY_ROUTES` (`convex/lib/noMemory.ts`) asks `accessLog.noMemoryRefusal` before its own handler runs, however the route was registered. The decision is `memoryVerdict` (`convex/lib/noMemoryDecide.ts`):

- A session without memory is refused any listing (search, feed, similar, blame, decisions, patterns, timeline, the org tree, loose sessions and health, the sessions of a folder, moments, reviews transcript, the analysis inputs) and any session it names outside its tree. Its tree is the topmost session without memory above it and everything started below that one, so a child reads its parent, its siblings and the sessions below, and a workflow station reads the session it works on. A parent with memory that started a child without it stays closed to that child. The walk up is bound to five hops. A child of such a session counts as running without memory even before it has copied the flag.
- Any agent, with or without memory itself, is refused a session that ran without memory, unless it started that session. A commit's session trailer still opens the session for the person, and another agent gets the refusal. The sessions a call names are the ones `fork`, `terminal/pane`, `terminal/watch`, `sessions/state/get` and `sessions/originator` open too.
- A reference is judged as the handler ranks it, the caller's own session first and then one the caller may read. When that finds nothing it asks the lookup `/cli/sessions` uses, which also follows a managed session's own id to the session it runs. A session the caller cannot read is answered nothing here: the handler's own 404 says that.
- Writes that keep something for later sessions are refused to a session without memory: `decisions/add`, `patterns/add`, and a doc created or updated with `pinned: true` (a project's memory is its pinned docs). Decisions it asks the person to answer (`/cli/decide`) still work.
- The project's context is never refused. For a session without memory the gate sets `no_memory` in the body, and the answer has no pinned docs, also when the body names a project or another session.

The refusal is a 403 with `code: "FORBIDDEN"` and `no_memory: true`. Its `error` text says why, and the CLI prints it as it is.

`noMemory.guard.test.ts` loads the router and fails on a `/cli/` route that is in neither `MEMORY_ROUTES` nor `lib/noMemoryRouteList.ts`, so a new route has to choose a side. It calls every gated route as a session without memory and expects the refusal, which fails a route that bypasses the router. A listing in `MEMORY_ROUTES` also says how it leaves sessions without memory out for another agent, or why it holds none, and the test fails on an entry that says nothing.

## NM4. One rule for staying out of memory

`leavesNoMemory` (`convex/lib/searchSelf.ts`) is the rule: a session without memory is not offered to an agent that looks through the others. When the call names an agent session the gate sets `agent_read` in the body, and the function behind the route applies the rule to the row it already holds: search and the feed (so also the recent sessions list the SessionStart hook builds), similar and blame, the inbox, what the person typed and viewed, bookmarks, the sessions under a person, the org tree, the loose sessions and the health report, the scope feed and summary in the org, the sessions of a folder that `cast sharing` lists, and the MCP session cards an outside agent reads. Decisions and patterns hold only the id of the session they came from, so they read it once for each distinct source in the answer. The pinned docs of a project's context go, its goal and instructions stay. Moments, reviews and the task timeline and history hold no conversation row, and say so in `MEMORY_ROUTES`.

What a person sees in the app does not change: their session list, search in the app and opening the session never ask the rule. On the CLI a person at a terminal names no session, so they still find everything.

Apart from the decisions and patterns, the rule reads a field the row already holds. It adds no read per session.

## NM5. The daemon starts it that way

The daemon learns the flag from the server row at every launch, never from the first start command. It asks the answer every launch already reads, `conversations:getProjectInfo`, which now carries `no_memory` (the one Convex change: no new function). A start, a resume, a revive after a crash or a reboot, an account switch, an agent or backend switch and a fork each ask again (`packages/cli/src/noMemoryLaunch.ts`, loaded on demand). A Claude SDK host that comes back from its saved launch spec takes the switches from the row now (`launchEnv` in `claudeSdk/backend.ts`), so a stale spec cannot carry the old answer.

A launch of a session without memory gives the agent its per-launch switches and sets `CODECAST_NO_MEMORY=1` in its environment. The start hooks read that variable. Nothing is written into the person's own config file. A session with memory, and the person's own terminal session, start with the same arguments and environment as before, and `daemon.noMemory.test.ts` compares them.

If the daemon cannot learn the flag (the server is unreachable) it uses the last answer this machine saw for that conversation (`no-memory-seen.json` in the config directory, sound because the flag never changes). With no earlier answer it does not start the agent. The session shows "Not started: the server did not say whether this session runs without memory ..." and starts when the server answers. This follows how a launch treats the profile it cannot read: it refuses and does not guess. A conversation the server has no row for, such as a person's own terminal session, runs with memory as today. The resume of a pane that is still alive does not ask, so an outage never closes a running session.

`noMemoryLaunch.guard.test.ts` finds every launch primitive in `packages/cli/src` and fails on one whose function is not in `LAUNCH_PATHS`. Each entry says what that path does: applies the flag, refuses a session without memory, or is exempt and why.

### The start block

For a session without memory the block has no recent sessions list and no pinned docs. It keeps the project's goal and instructions, and starts with one line saying the session runs without memory and that `cast search`, `cast read`, `cast context` and the like are refused. The daemon renders the block from the warmer's cache, which is built without a session, so the same code drops the parts at render time (`stableContext.ts`). It covers the SessionStart hook and the file the daemon pre-renders for a Claude launch, Codex's developer instructions, Grok's rules file, and the project block the task context hook puts back after a compaction or a resume (`projectWithoutMemory`). The guidance installed into the person's instruction files (the "Memory" section) is static and stays, so the line at the top of the block is what tells the agent to skip it.

Subagents of Claude Code inherit the environment, so they inherit the switch and the flag. No hook of codecast starts on a subagent, so none hands one the block again.

### What each agent gets

The table is data in `packages/shared/contracts/noMemoryLaunch.ts` (`NO_MEMORY_COVERAGE`), so the screen that shows the switch can show the same words. Each row names its source and the day it was read. An agent whose public docs name no setting is "not covered", and the daemon changes nothing for it except the flag the hooks read.

| Agent | Per-launch switch | What it turns off | Source |
| --- | --- | --- | --- |
| Claude Code | `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` in the environment | auto memory, and the notes subagents keep. CLAUDE.md, skills and hooks still load | code.claude.com env-vars, memory and sub-agents pages |
| Codex | `-c memories.use_memories=false -c memories.generate_memories=false` in a pane, the same keys in the thread's `config` for the app server | memories are neither read nor made. AGENTS.md still loads | developers.openai.com Codex config reference and memories page |
| Grok | `GROK_MEMORY=0` in the environment | cross-session memory. Rules still load | docs.grok.com settings reference |
| Gemini | none | not covered: it writes notes into GEMINI.md and its docs name no per-launch switch | gemini-cli docs |
| Cursor, OpenCode, pi, Muse, Antigravity | none | not covered: the docs read name no memory setting | see the table's `source` fields |

All were read on 2026-12-24. The Codex app server's docs do not show dotted keys in a thread's `config`. That form is what the config reference describes for `-c`, and it is an unverified assumption for the thread.

## What it does not cover

- A call that names no session (NM2).
- Reads that need no session of their own: the app, the person's own shell, the daemon.
- The MCP endpoint names no session. A session without memory that has the codecast MCP server set up can still see the session cards there.
- The routes that get, list and search docs stay open: a doc is a work object a person can point an agent at. Only a doc that is pinned as project memory is refused as a write.
- The analysis inputs (`org/analysis-inputs`) are refused to a session without memory, but another agent's answer still lists its sessions: the file that builds it has no room to carry the rule through its parts.
- A terminal pane named only by its device and target, with no conversation, is not gated: no index says which session owns a pane.
- The installed memory guidance in the person's instruction files stays, as the start block's first line is what overrides it. An agent that ignores that line still gets refusals from the server.
- A route about a work object (a task, a plan, a run, a project, a checkout, an artifact) that names the session working on it is the work object's own record, and stays open. `work/context` shows the summaries of the sessions linked to a task, and a checkout lists the ids and files of the sessions writing in it.
- Routes judged to hand back no other session's words (tasks, plans, pull requests, chat, calls, replays) are listed as open in `lib/noMemoryRouteList.ts`. Move one to `MEMORY_ROUTES` if that turns out wrong.
- Other agents' own notes where the table says "not covered", and Claude Code's CLAUDE.md, Codex's AGENTS.md, skills and hooks, which are instructions and stay.
- A workflow station or a defined agent that `agents/runtime.ts` runs in a pane has a run id and no session row, so there is no flag to ask. A station started as a session goes through `start_session` and gets the flag.
- The fenced execution runtime (`CODECAST_FENCED_EXECUTION_V1`, off by default) refuses to start a session without memory, because its drivers carry no switches yet.
- An older server answers `getProjectInfo` without the flag. Convex is deployed before a CLI release ships, so this holds only for a CLI run from source against an older deploy.

## Recaps and Ask

The "Since you looked" recap is the person's own view of one session and stays. `cast read --ask` goes through the gate as a read of the session it names. `cast ask` and the start context go through search.
