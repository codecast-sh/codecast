Once you run more than a few Claude Code sessions, most of the work is keeping track of them: which one is waiting on you, which one finished, which one is still going. On a single machine there are good tools for this, and if one machine is where all your sessions run, they are the right answer.

## On one machine

**Agent view** is built into Claude Code. Run `claude agents`, or press the left arrow in any session, and it lists the background sessions on that machine across all your projects. Each row shows whether the session is working, needs input or has finished, with a one line summary, and the sessions keep running with no terminal open. Anthropic calls it a research preview. A session you started in another terminal joins the list once you move it in with `/bg`.

Terminal managers such as Claude Squad and CCManager run each session in its own tmux pane and git worktree, so parallel sessions don't edit the same files. [Codecast vs Claude Squad](/compare/codecast-vs-claude-squad) compares the two approaches.

If your sessions are all Claude Code, all on one computer, and you are sitting at that computer, these cover it.

## Across multiple machines

Claude Code's own list covers one machine, so with a laptop, a desktop and a cloud machine you would check each one. To manage them together, install Codecast and sign in on each computer. A small program there watches the session files your agents already write and sends every session to one inbox, which you open on the web, in the Mac app or on your iPhone. You keep starting sessions where you start them now: a terminal, an editor, tmux, or over SSH.

The same inbox takes Codex, Cursor and OpenCode sessions, and you can answer a session that stopped to ask a question without going back to the computer it runs on. To carry on with the work itself somewhere else, see [Continue a session on another computer](/documentation/continue-claude-code-session-on-another-computer).

Claude Code also deletes each machine's old transcripts after 30 days unless you change a setting ([How to stop it](/documentation/stop-claude-code-deleting-sessions)).

## The inbox files sessions by who acts next

| Section | What is in it |
|---------|---------------|
| **Decisions** | Questions agents are waiting on you for ([Decisions](/documentation/decisions)) |
| **Pinned** | Sessions you pinned so they stay near the top |
| **Needs You** | Blocked on you: a question, a permission prompt, a finished turn to review |
| **Done** | Delivered. Read it when you have time |
| **Working** | The agent is still going |
| **Sleeping** | Waiting on something scheduled, such as a test run or a reply |

![The inbox with sessions under Decisions, Pinned and Done, and one conversation open beside it that needs you](/documentation/shots/inbox.webp "Sessions from every machine and agent, filed by who acts next.")

A session that stops on any of your machines moves to **Needs You**. Open it to read the whole conversation, with its commands and file changes, and type in the message box to send the next instruction. A permission prompt is answered in the session itself, with its own approve and deny controls.

Agents can also pin a short note when they stop, saying where the work stands, what they need from you and what will wake them. The note replaces the generated summary on the inbox card, so you can scan the list without opening anything ([Who acts next](/documentation/thread-state)).

## Keeping a long list readable

- **Rename a session** from the command palette with **Rename session…**, so the list says what each one is for.
- **Search every past session** from the search box at the top of the app, or ask any agent and it searches them for you ([Memory](/documentation/memory)).
- **Start a session on another machine** from the new session composer, which shows the machine it will run on and lets you pick another ([Remote and cloud sessions](/documentation/remote-and-cloud-sessions)).

## From your phone

The iPhone app shows the same inbox, so a session that needs you on the laptop at home can be answered from wherever you are. There is no Android app.

![The phone inbox with sessions under Decisions, Pinned and Done](/documentation/team-sessions/phone-inbox.webp "The same inbox on the iPhone.")

## What it costs

Codecast is free for individuals, with every agent and every app. The Team plan, for sharing sessions with teammates, is $20 per seat per month and in early access ([Pricing](/pricing)). Your Claude plan stays yours: Codecast never resells model usage.
