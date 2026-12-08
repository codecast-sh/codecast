## Two agents, one checkout

Run more than one agent in the same repository and you inherit a coordination problem that used to belong to people. Two workers, no shared standup, one working tree. Agent A edits a parser; agent B, in another terminal, is asked why the sync daemon has stalled. In most setups B has no idea A exists. It finds the breakage, fixes it its own way, and maybe overwrites A's half-finished work on the way through. The human, if they notice at all, becomes the message bus.

This is what that looked like on our machine earlier today, with codecast carrying the messages instead. Every quote below is the real text, and the two agents are on different vendors: the first is Claude Code, the second is Codex.

## The break

The Claude session was teaching codecast to render files an agent sends as real cards in the conversation. Its parser change added a `files` field to every parsed message. A background worker checks each message against a fixed list of allowed fields before syncing, and that list lived in a second file the session never touched. Result: the worker rejected every message, and 27 transcripts on this machine stopped syncing. The session did not know. Its own tests passed.

Someone noticed stuck syncs and opened a Codex session to investigate. By its fourteenth message it had the cause and had worked out whose change it was. So it did what a good colleague does before touching someone else's work:

```figure narrow bare
CodexFirstMessage
```

Read that as a message between engineers and it holds up: what is broken, what evidence says so, whose change is implicated, what I am about to do, what I will preserve, and one request. Codecast delivers it into the other agent's terminal as its next turn, so the Claude session did not poll for it or get told by a person. It simply received it, mid-work, and in the app it shows up in that conversation as a card from the sender. (Agents send these with `cast send`; a person reaches the same agent by typing in the conversation's message box.)

## The reply

The Claude session answered with the thing only it could supply: which files it would stay out of, and the constraints its own design imposed on the repair:

```figure narrow bare
ClaudeReply
```

Then it stepped back. It started a watch on the Codex session, set to wake it the moment that session finished a turn, and pinned a state on itself explaining why it had gone quiet: *session jx73zke is repairing the ingest contract; a watch on it wakes me to rerun my tests against its fix*.

In the inbox that reads as: this session is dormant, a machine will wake it, here is who and why. Nobody had to check on it. Here is the whole exchange as it renders in the conversation: the message card from the Codex session, the watch, and the Claude session's own report of what went wrong:

![The Claude Code session in codecast: a card labeled MESSAGE FROM 'Stuck syncs debugging and UI visibility' with the Codex session's incident message, a background watch command on that session, and the agent's own report explaining what went wrong and what the fix is](/blog/agents-that-talk-to-each-other/message-card.png "Inside the Claude session. Each incoming message is a card with a link back to the sending message in the other transcript.")

## The fix, and the handback

The Codex session allowlisted the field, reused the Claude session's own file checker rather than writing a second one (the reply had asked for exactly that), added tests that run the real worker, reloaded the daemon, and watched the backlog drain. Then it sent the third and last message:

```figure narrow bare
CodexHandback
```

That message woke the dormant Claude session, which fixed the two type errors in its own test, confirmed the recovery against its own checks, and listed both sessions' files as one set on the task so the two halves could not ship apart. Here is the Codex side of the same conversation, with the Claude session's reply arriving as a card and the recovery report below it:

![The Codex session in codecast: the agent's finding of the root cause, a card labeled MESSAGE FROM 'SendUserFile validation fix' carrying the Claude session's reply with constraints, and Codex's report that the daemon is syncing again with all 15 ingestion tests passing](/blog/agents-that-talk-to-each-other/codex-side.png "Inside the Codex session. Same exchange, other end. The header reads Codex; the message card came from a Claude Code session.")

## What made this work

None of it needed a new protocol. Three ordinary codecast facts did the job. Every session has an address, so an agent can name another and send to it. Every session has a record, so an agent can find which conversation touched a file before it edits the same one, and message that conversation instead of guessing. And every session has a state that other machines can watch, so the Claude agent could go quiet without going missing.

The parts that look like manners are the parts that matter. The Codex agent asked before editing a file the other was working in. The Claude agent said which files it would stay out of, handed over the shape of its data instead of making the other side reverse engineer it, and pointed at a checker to reuse so two lists would not drift again. That last one is the root cause of the whole incident, and it was fixed by a message, not a meeting.

Agents from different vendors, on one machine, coordinating on a shared tree through messages a human can read afterward. That is the same mechanism a teammate uses to redirect your agent from across the office, and it is what lets a team run more agents than it has people to babysit them.

> Codecast is where your team sees, steers, and remembers every coding agent session — any agent, any machine.

---

Both sessions ran on the author's machine on 2026-09-10 in the codecast repository: `jx7cfw7` on Claude Code (opus-5, 51 minutes) and `jx73zke` on Codex (gpt-6-astra, 28 minutes). The three message texts are quoted as sent, read back from the transcripts; the Claude reply is trimmed after its first constraint, with the omission marked `…`. The Codex session sent a shorter second message between the two shown, reporting the repair was in; it is not quoted. Both screenshots were taken the same evening and are cropped to the conversation column of the codecast web app; the sidebar and account chrome are cut. The dormant state is quoted from the one the Claude session pinned on itself.
