# Sessions without memory

A session started without memory reads no other session and leaves nothing for later sessions to find. This page covers the server half (the flag, the refusals and the one rule that keeps such a session out of other agents' view) and the daemon half (what every launch of such a session does). The controls on web and phone come in a later change.

It is not a sandbox. The agent runs on the person's machine and can still open old transcripts and notes as files. The switch removes the normal ways in, and any text beside it has to say so.

## NM1. One flag, set at birth

`conversations.no_memory` is set when the session is created and only ever turns on, never off. A new session takes it from the start request (the web's start action, `createQuickSession`, `insertStartedConversation`, `/cli/spawn`) or from the session it comes from: a parent, a fork or agent switch of it, a spawner, a handoff source, the run a workflow station works in. `noMemoryFor` (`convex/lib/sessionStarts.ts`) is the one function every creation site calls, and `noMemory.guard.test.ts` lists those sites so a new one has to say whether it hands the flag down. A child whose parent is learned only later (a row learns its parent within its first sync) takes the flag then: every place that sets a parent, a spawner or a fork origin on a conversation after its birth (`setParentConversation`, `linkSessions`, `linkSpawnedBy`, `linkPlanHandoff` and `adminLinkChildrenBySessionId`) spreads `inheritNoMemory(parent)` into its patch, and `noMemory.guard.test.ts` counts those places, so a new one has to say whether it hands the flag down. A trigger run that was born with its parent already linked takes it the first time it is stamped. A person who drags a session under a new parent (`ownersChange.adoptParent`) keeps the session's history as it is and does not hand the flag down: the gate already counts the adopted session under that parent. A resume, a compaction and a switch to another agent keep the same row, so they keep the flag. Asking for it off never undoes a parent's.

A session that was deleted and is restarted from a stale tab is made again from what the tab remembers (its title, folder and agent), and that does not include the flag. It comes back without it.

The flag moves nothing about who can see the session. `workspace`, `team_id`, `is_private` and `team_visibility` follow their own rules, and a test compares them with and without the flag.

## NM2. Which session is asking

The CLI's HTTP layer (`cliHttp.ts`) sends two headers on every call to a `/cli/` path of the person's own server (never to another host or path, such as the public MCP registry), the agent's own session uuid and the conversation id its harness exported (`shared/contracts/memoryCaller.ts`). Both come from the environment the agent handed its shell, so a person's own terminal sends neither, and the daemon, which belongs to no session, drops every variable that names one from its own environment when it starts. The server resolves the headers to one of the caller's own sessions (`resolveSearchSelf`) and treats an unresolved claim as no caller.

A call without the headers is not refused: a person's shell, a hook with no session and a CLI older than this change all look the same. The headers say which session is asking, they do not prove it.

The recent sessions list is for an agent whatever names it. Every stable-context read of the feed says so in its body (`agent_read`), so what the daemon's warmer caches for the next session already leaves out a session without memory.

## NM3. One gate on the server

`gateMemoryRoutes` (`convex/lib/noMemoryGate.ts`) wraps the router http.ts is made through. A route listed in `MEMORY_ROUTES` (`convex/lib/noMemory.ts`) asks `accessLog.noMemoryRefusal` before its own handler runs, however the route was registered. The decision is `memoryVerdict` (`convex/lib/noMemoryDecide.ts`):

- A session without memory is refused any listing (search, feed, similar, blame, decisions, patterns, timeline, the org tree, loose sessions and health, the sessions of a folder, moments, reviews transcript, the analysis inputs) and any session it names outside its tree. Its tree is the topmost session without memory above it and everything started below that one, so a child reads its parent, its siblings and the sessions below, and a workflow station reads the session it works on. A parent with memory that started a child without it stays closed to that child. The walk up is bound to five hops. A child of such a session counts as running without memory even before it has copied the flag.
- Any agent, with or without memory itself, is refused a session that ran without memory, unless it started that session. A route that takes ids in a batch (`/cli/inbox`, `/cli/sessions`) checks at most 100 of them (`MAX_BATCH`), drops the refused ones, says in its answer how many it left out (`left_out`, a number added next to the other fields, which an older CLI ignores) and refuses only when none is left. A commit's session trailer still opens the session for the person, and another agent gets the refusal. The sessions a call names are the ones `fork`, `terminal/pane`, `terminal/watch`, `sessions/state/get` and `sessions/originator` open too.
- A reference is judged as the handler ranks it, the caller's own session first and then one the caller may read. When that finds nothing it asks the lookup `/cli/sessions` uses, which also follows a managed session's own id to the session it runs. A session the caller cannot read is answered nothing here: the handler's own 404 says that.
- Writes that keep something for later sessions are refused to a session without memory: `decisions/add`, `patterns/add`, and a doc created or updated with `pinned: true` (a project's memory is its pinned docs). Decisions it asks the person to answer (`/cli/decide`) still work.
- The routes that show a work object with its sessions around it (`work/context`, `work/get`, `pr/show`, `/cli/docs/list`, `/cli/docs/search`) are never refused, because the task, the pull request or the doc stays readable. The gate sets `agent_read`, and the function leaves out the quiet sessions and the docs they wrote (`sessionLeftOut`, `docLeftOut` in `lib/searchSelf.ts`): a task's `change_session`, the session behind a comment, the related docs, the sessions linked to a pull request. A session without memory is told of none of those sessions, so for it the gate sets `no_memory` and every session is left out. The text of a comment stays, as the task's own record.
- The project's context is never refused. For a session without memory the gate sets `no_memory` in the body, and the answer has no pinned docs, also when the body names a project or another session.

The refusal is a 403 with `code: "FORBIDDEN"` and `no_memory: true`. Its `error` text says why, and the CLI prints it as it is.

`noMemory.guard.test.ts` loads the router and fails on a `/cli/` route that is in neither `MEMORY_ROUTES` nor `lib/noMemoryRouteList.ts`, so a new route has to choose a side. It calls every gated route as a session without memory and expects the refusal, which fails a route that bypasses the router. A listing in `MEMORY_ROUTES` also says how it leaves sessions without memory out for another agent, or why it holds none, and the test fails on an entry that says nothing.

## NM4. One rule for staying out of memory

`leavesNoMemory` (`convex/lib/searchSelf.ts`) is the rule: a session without memory is not offered to an agent that looks through the others. When the call names an agent session the gate sets `agent_read` in the body, and the function behind the route applies the rule to the row it already holds: search and the feed (so also the recent sessions list the SessionStart hook builds), similar and blame, the inbox, what the person typed and viewed, bookmarks, the sessions under a person, the org tree, the loose sessions and the health report, the scope feed and summary in the org, the sessions of a folder that `cast sharing` lists, and the MCP session cards an outside agent reads. Decisions and patterns hold only the id of the session they came from, so they read it once for each distinct source in the answer. The pinned docs of a project's context go, its goal and instructions stay. The suggestion profile is mined from what the person typed, and `getRecentUserInputs` skips a session without memory, so a quiet session's prompts never enter it. The daily priorities pass leaves a session without memory out of its input (`priorityPassInputs.ts`) too, while the person's own list stays as it is. The text beside the switch has to say that the priorities pass does not read such a session. A chat line a session typed names the session's title, and the line of a session without memory carries none (`chat.ts`, `chatSessionReplies.ts`). Moments, reviews and the task timeline and history hold no conversation row, and say so in `MEMORY_ROUTES`.

What a person sees in the app does not change: their session list, search in the app and opening the session never ask the rule. On the CLI a person at a terminal names no session, so they still find everything.

Apart from the decisions and patterns, the rule reads a field the row already holds. It adds no read per session.

## NM5. The daemon starts it that way

The daemon learns the flag from the server row at every launch, never from the first start command. It asks the answer every launch already reads, `conversations:getProjectInfo`, which now carries `no_memory` (the one Convex change: no new function). A start, a resume, a revive after a crash or a reboot, an account switch, an agent or backend switch and a fork each ask again (`packages/cli/src/noMemoryLaunch.ts`, loaded on demand). A Claude SDK host that comes back from its saved launch spec takes the switches from the row now (`launchEnv` in `claudeSdk/backend.ts`), so a stale spec cannot carry the old answer.

A launch of a session without memory gives the agent its per-launch switches and sets `CODECAST_NO_MEMORY=1` in its environment. The start hooks read that variable. Nothing is written into the person's own config file. A session with memory, and the person's own terminal session, start with the same arguments and environment as before, and `daemon.noMemory.test.ts` compares them.

The answer comes in this order: the server's row, then the answer this machine saved for the conversation (`no-memory-seen.json` in the config directory), then the flag of the saved launch spec of an SDK host (`CODECAST_NO_MEMORY` in its env), then "with memory" for a row the server answers with null (no access, a token that does not verify, an expired temporary session) or for a conversation the server has no row for, such as a person's own terminal session. A null row never overwrites a saved answer. When the server cannot be asked at all and nothing is saved, an SDK host that comes back from its saved spec follows that spec (an old spec without the flag starts with memory, one with it starts without) so an outage does not refuse every ordinary session. Every other launch has no spec to follow and does not start the agent: it says "Not started: the server did not say whether this session runs without memory ...", and the next message sends it again. This follows how a launch treats the profile it cannot read: it refuses and does not guess. The resume of a pane that is still alive reuses it whatever the answer, so an outage never closes a running session.

A daemon started from the shell of a session without memory (`cast start` typed by its agent) drops the flag and the switches that came with it from its own environment (`dropNoMemory`), so the sessions it launches follow their own rows.

What retries by itself after a refusal: the resume line, the blank pane and the blank Codex recovery try again on the next delivery to the session, and a Codex thread that was being rehydrated after a restart tries again after 30 seconds. What does not: `start_session` (the error comes back to the caller), the herdr take, a backend switch and a Grok direct start. Each of those needs a person or a message to try again. A trigger run is failed with its own words (nobody is there to send a message), and the session that set the trigger is not marked failed for it.

The saved answer is sound because the flag only ever turns on, and a row learns its parent within its first sync, before the first launch in nearly every case. The limit: a session that got its flag from a parent learned after its last launch on this machine, and that comes back during an outage, follows the older answer (with memory). The server's row wins as soon as it can be read.

A workflow run started from a session without memory runs on the same terms. The run's own session (its primary conversation) takes the flag from the session that started it. Every start of the runner (a `run_workflow` command, the daemon's resume sweep) asks the gate for that conversation (`launchWorkflowRun`) and puts every agent's switches and `CODECAST_NO_MEMORY=1` into the runner pane's environment (`runnerMemoryEnv`). The runner's inline agents inherit it: a Claude node reads the env (and gets the line as below), a Codex run gets its switches as `-c` arguments (`codexExecArgs`), and a tmux pane gets them in its command. A station started as a session still goes through `start_session` and asks about its own row. A runner that the flag cannot be told for, or whose run cannot be read, does not start. The resume sweep tries again for a run this machine already drove, and a `run_workflow` command answers with the error. A runner a person starts by hand in their own terminal (`cast workflow run`) is the person's own session and starts as today.

`noMemoryLaunch.guard.test.ts` finds every launch primitive in `packages/cli/src` and fails on one whose function is not in `LAUNCH_PATHS`. Each entry says what that path does (applies the flag, refuses a session without memory, or is exempt and why) and how many launch primitives its function holds. A second launch added to a listed function changes the count and fails the guard until someone has read it and changed the number.

### The start block

For a session without memory the block has no recent sessions list and no pinned docs. It keeps the project's goal and instructions, and starts with one line saying the session runs without memory and that `cast search`, `cast read`, `cast context` and the like are refused. The daemon renders the block from the warmer's cache, which is built without a session, so the same code drops the parts at render time (`stableContext.ts`). It covers the SessionStart hook and the file the daemon pre-renders for a Claude launch, Codex's developer instructions, Grok's rules file, and the project block the task context hook puts back after a compaction or a resume (`projectWithoutMemory`). The line also reaches an agent with stable mode off, where no hook prints the block, and then only the line, never the person's feed, project or org. Codex's developer instructions and Grok's rules file get it through the same builder (`noMemoryLineOnly`, which records no card). For Claude the daemon uses the per-launch channel each path already has: the typed tmux line, a resume line and a blank pane add `--append-system-prompt "$(cat <0600 file>)"` (merged into the definition's own prompt where there is one), an SDK host adds it to its `appendSystemPrompt` (kept in the saved spec), a trigger run and `cast exec` add it to the child's arguments, and the workflow runner's inline Claude node does the same (`inlineClaudeArgs`). With stable mode on the hook prints it, and no launch adds it again, so it comes once. A typed line that already carries the person's own `--append-system-prompt` keeps it and goes without the line, because Claude reads only the last one (`withLineWords`). Codex in a tmux pane, Gemini, Cursor, OpenCode, pi, Muse and Antigravity have no per-launch channel with stable mode off, so a session of theirs gets the switches in the table and the server's refusals, and no line.

The guidance installed into the person's instruction files (the "Memory" section) is static and stays, so the line at the top of the block is what tells the agent to skip it.

The hook script prints the folder's saved block (recent sessions and pinned docs, for a terminal start with no session) only when `CODECAST_NO_MEMORY` is unset. With the flag set it goes to `codecast stable-context`, which builds the block without those parts.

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
- A doc named by its own id stays open (`/cli/docs/get` and the `live/*` routes, which answer in the doc's title): a doc is a work object a person can point an agent at. The doc list and search leave out what a session without memory wrote. Only a doc that is pinned as project memory is refused as a write.
- A session without memory that reads the chat room it is in sees the titles of the ordinary sessions that wrote there, as every member does.
- The analysis inputs (`org/analysis-inputs`) are refused to a session without memory, but another agent's answer still lists its sessions: the file that builds it has no room to carry the rule through its parts.
- A terminal pane named only by its device and target, with no conversation, is not gated: no index says which session owns a pane.
- The installed memory guidance in the person's instruction files stays, as the start block's first line is what overrides it. An agent that ignores that line still gets refusals from the server.
- A route about a work object (a plan, a run, a project, a checkout, an artifact) that names the session working on it is the work object's own record, and stays open: a checkout lists the ids and files of the sessions writing in it.
- Routes judged to hand back no other session's words (plans, calls, replays, the rest of the tasks, pull requests and chat) are listed as open in `lib/noMemoryRouteList.ts`. `noMemory.openRoutes.test.ts` calls each one both ways, an ordinary agent naming a session without memory and a session without memory naming an ordinary one, and fails on an answer that carries the other session's words. It is driven by the list, so a new open route is in it the day it is listed. Move a route to `MEMORY_ROUTES` if that turns out wrong.
- Other agents' own notes where the table says "not covered", and Claude Code's CLAUDE.md, Codex's AGENTS.md, skills and hooks, which are instructions and stay.
- A workflow station or a defined agent that `agents/runtime.ts` runs inline has no session row of its own. It takes the flag of its run's session from the runner's environment (see NM5). A station started as a session goes through `start_session` and asks about its own row.
- The fenced execution runtime (`CODECAST_FENCED_EXECUTION_V1`, off by default) refuses to start a session without memory, because its drivers carry no switches yet.
- An older server answers `getProjectInfo` without the flag. Convex is deployed before a CLI release ships, so this holds only for a CLI run from source against an older deploy.

## Recaps and Ask

The "Since you looked" recap is the person's own view of one session and stays. `cast read --ask` goes through the gate as a read of the session it names. `cast ask` and the start context go through search.
