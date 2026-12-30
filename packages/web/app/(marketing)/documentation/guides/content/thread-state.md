A long session is hard to walk back into. The transcript holds everything the agent did, in order, which is the wrong shape for the question you have when you open it: where does this stand right now?

With Thread State on, the agent keeps one short note pinned to the session that answers that question: what it is working on, where things stand, what comes next, and whether anything is yours to decide. It rewrites the note as the work moves and clears it when it stops being true. You see it on the composer the moment you open the session, and on the session's inbox card before you open anything.

![The pinned state open on the composer: the headline, then the agent's ask, a Done checklist and a Next line; under it the same state as one line above the message box](/documentation/thread-state/pinned-panel.webp "A pinned state in a conversation. At rest it is one line above the message box. Click it and the whole note stands on top.")

## Turn it on

Open **Agent features** (under **More** in the sidebar), pick the computer your agents run on, and switch on **Thread State** in the **Context** group. Sessions that start after that keep a pinned state. Click the card for what you'll see and a request to try.

You don't need to ask for it once it is on, but you can steer it:

- "Keep your thread state current while you work through this refactor."
- "Put the open question about the API key in your pinned state."
- "Clear your pinned state, the work is done."

## What you see

**In the conversation**, the note is one line above the message box, across from the model:

- The mark says who acts next: in progress, needs you, complete or sleeping. When the session waits on you, the words are what it asks. Otherwise they are the headline, where the work stands. A yellow count says how many things it needs from you.
- At the end, how old it is, such as *4m*. Once the thread has run well past the note, it turns yellow, and when messages are why, it counts them: *4h · 64 new messages*.
- While the agent works, its live status takes the line and the note shrinks to a pin and its count.
- To keep it out of the way, press the small arrow beside it. The line folds to the pin and its count in every session on this device until you press the arrow again. The pin still opens the whole note.

Click the line and the whole note opens above the composer. Each thing the agent needs from you is its own row: click one to quote it into your message, or to open the decision it is about. The note stays open while you type, so you can answer several in one message. A row that ends in a command has a **Copy** button. Under the asks, **Done** is a checklist of what is finished, and **Next** says what happens next and when. The unpin button clears the note; a toast reads *Pinned state cleared* with **Undo**.

**On the inbox card**, the note replaces the generated summary with one line: what the agent needs from you when there is something, otherwise the headline. A small pin marks it, colored by status, and a chip names a blocked, done or sleeping session so you can scan the inbox without opening anything. The phone's inbox shows the same line.

![Inbox cards with pinned lines: one under Needs You asking for a staging API key, one under Working on webhook retry backoff](/documentation/thread-state/inbox-card.webp "The pinned line on inbox cards, colored by status.")

## Who acts next

The status on the note decides where the session files in your inbox when the agent's turn ends.

```figure
WhoActsNextFigure
The status the agent pins decides the inbox section. A turn that says nothing files under Needs You, so you open it and find out.
```

- **Needs you** is the status that asks for you. It brings a stashed session back to the inbox, so agents use it only when they truly can't continue without you. **Complete** brings back one you closed too, unless it is a role's or a repeating trigger's. A question that can wait goes to your [decision queue](/documentation/decisions) instead.
- **Complete** and **Sleeping** cover only the turn that set them. A sleeping note says what will wake the session: a schedule, a background job, a reply from another session.
- When you send the session a message, the note comes down, because you have answered it. The agent pins a fresh one when its turn ends. A message from another session or a scheduled wake leaves the note standing.

## A note that has gone stale says so

Nothing forces an agent to keep the note current, so codecast never pretends it is. Every note shows how far the thread has moved since it was written, and the line changes as that gap grows.

```figure
FreshnessFigure
Fresh, aging, then hidden by messages; hours only age it.
```

For its first 60 messages the note is fresh. After that its age turns yellow and the line counts the messages since. At 200 messages it is hidden everywhere, because a line the thread has run far past is worse than no line. Time counts too, more gently: after 12 hours the note's age turns yellow, but the clock never hides it. A quiet thread hasn't changed, so a finished session's note still says where it ended days later. Each rewrite starts both counts again.

## When something is off

| What you notice | What to do |
|-----------------|------------|
| No pinned state on new sessions | Check that **Thread State** is on for the computer the session runs on, in **Agent features**. Sessions already running when you switched it on don't pick it up |
| The note says the agent is waiting on something that already happened | Tell the agent. It rewrites the note when it ends that turn |
| A session sits in Needs You but needed nothing | The agent ended its turn without saying who acts next. Ask it to keep its pinned state current |
| You cleared a note by mistake | Click **Undo** on the toast, or ask the agent to pin it again |
