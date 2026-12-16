A lot of tasks in Codecast are written by agents. A session finishes its work, notices two things it was not asked to fix, and files them as follow-ups before it stops. Its last reply names them, and the tasks sit there with a title, a description and a repository, ready for someone to work on. Until last week, putting one of them to an agent meant opening the task, opening the agent picker and choosing an agent. Now each task has a **Start** button in its header and on its hover card, and one press starts a session on it.

## Where the button is

Open a task and the button sits at the right end of the header, beside the menu and Share. It carries the glyph of the agent it will start. Here it is on a task filed for us on December 14, when main went red and no CI run had tested the last six commits on their own, so someone had to find which one broke it:

![The header of a Codecast task page: "Find which of 6 commits broke main: fe84c7a..42acc45", ct-111566, open, high priority, with a blue Start button and a caret at the top right](/blog/start-an-agent-on-a-task/task-header.png "The task page on codecast.sh. Start carries the Claude glyph because Claude is the default agent on the account we captured it from.")

The same button is on the hover card a task reference shows wherever it appears, such as an agent's reply. So when a session ends by listing what it filed, you can hover each one and start it without leaving the conversation.

```cards 380
![The hover card of a task reference in Codecast, with the task's title and status above a band holding a Start button and Open task](/blog/start-an-agent-on-a-task/hover-card.png)
The hover card for the same task, opened from a progress note in one of our own sessions that names it. With no session on the task yet, the band holds only Start and Open task.
```

## What one press does

**Start** opens a new session with the agent you use by default: the one you saved under Settings, else the last one you picked by hand, else Claude. Codecast runs it on one of your machines, in the repository the task belongs to, and gives it the task's title. The session's first message is the task itself (its title, description, id and priority), and the session is bound to the task as the one working it, so the task page and every list that shows the task show that session from then on.

The page does not move. The button turns into the new session's chip, and the session shows up in your sidebar. That is deliberate: the common case is a session that filed three follow-ups, and you want to start all three from the same reply, then go and read each one when it has something to show.

To use a different agent for one task, the caret beside **Start** on the task page opens the agent picker with the task already chosen, the same picker as before.

## Resume, and when there is no button

The button reads the sessions already linked to the task and picks one of three things.

- **Start** when no session has worked the task yet, or the last one belongs to someone else.
- **Resume** when the last session on the task is yours, has finished, and got as far as running an agent. Resume wakes that session with its own agent and its whole history, which is usually what you want for a task that came back: the session already read the code.
- **No button** while a session is still working the task. Its chip shows in the card's band instead, so nobody starts a second agent beside one that is running. Done and dropped tasks have no button either.

Two details decide those cases. A session that only filed the task does not count as working it, so a follow-up stays startable after the session that wrote it goes quiet; it counts once it binds the task or moves it to in progress or in review. And a session that has been marked active for more than 30 days without a change is treated as one that never closed, not one at work, so it stops holding the task: the button comes back as **Start**, or **Resume** when that session is yours.

## Why it is one click

Starting an agent costs money, so almost everything in Codecast that starts one asks first. This button does not, because the card or page it sits on already shows the whole task, and the chip that replaces it shows what started. It starts one session on one task, the one you are looking at.

If you script, `cast task start ct-111566 --spawn` starts a session on a task from a terminal, with `--agent` for Claude or Codex and `--device` for the machine.

---

We did not press Start for these captures. By the time we took them, a later commit (a615860f7) had already brought the file that broke main back under its limit, so an agent on this task would have found nothing left to fix. What the press does is described from the code that shipped on December 13.
