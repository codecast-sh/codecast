Claude Code keeps each conversation in a file on the computer that ran it. To continue one on another computer, copy that file across, open a terminal in the project there, and resume the session by its ID:

```bash
claude --resume <session-id>
```

The project can sit at a different path on the second computer. We checked this on January 1, 2027 with Claude Code 2.1.358: a session copied from one folder resumed in another with its full history, and Claude Code told Claude both the new folder and the old one.

## Copy the session

1. **Get the code there first.** The session file holds the conversation only. Commit and push your work on the first computer, then pull it on the second.
2. **Find the session.** Transcripts are at `~/.claude/projects/<project>/<session-id>.jsonl`, where `<project>` is the folder's path with every character that isn't a letter or number turned into `-`. `/Users/alex/code/acme-api` becomes `-Users-alex-code-acme-api`. The newest file in there is usually the one you want.
3. **Quit Claude Code in that session**, so the file is complete and the two computers don't both add to it.
4. **Copy the file** into the same place on the second computer. If there is a folder beside it with the same ID, copy that too. It holds subagent transcripts and large tool outputs.
5. **Resume it** from the project folder with the command above.

With SSH between the two computers, run steps 4 and 5 on the second one:

```bash
mkdir -p ~/.claude/projects/-Users-alex-code-acme-api
scp "laptop:.claude/projects/-Users-alex-code-acme-api/<session-id>.jsonl" ~/.claude/projects/-Users-alex-code-acme-api/
cd ~/work/acme-api
claude --resume <session-id>
```

To have the session appear when you run `claude --resume` with no ID, name the folder after the project's path on the second computer instead. You can also leave the file anywhere and pass its full path: `claude --resume /path/to/<session-id>.jsonl`.

The file is plain text and contains whatever Claude read or printed, passwords included, so send it over a private connection.

## "No conversation found with session ID"

- **The file isn't under `~/.claude/projects/`.** Claude Code looks in the current project, then in every other project on that computer.
- **There are two copies.** When two other projects both hold the session, Claude Code reports it as not found instead of picking one. Remove one copy, or pass the full path of the one you want.
- **It was cleaned up.** Transcripts are deleted after 30 days by default ([How to stop it](/documentation/stop-claude-code-deleting-sessions)).

## After renaming or moving a project folder

The same command fixes this on one computer. Claude Code lists sessions by folder path, so after a rename the list looks empty, and the files are still under the old name. Run `claude --resume <session-id>` from the renamed folder, or run `claude --resume` and press `Ctrl+A` to list every project on the computer.

To change folders without losing the session from the list, use `/cd` inside Claude Code. It moves the session to the new folder's list.

## What Claude Code has for this

- **[Remote Control](https://code.claude.com/docs/en/remote-control)** lets you steer a session from a browser or the Claude app. The session keeps running on the first computer, which has to stay on.
- **`claude --teleport`** brings a [cloud session](https://code.claude.com/docs/en/claude-code-on-the-web) down to your terminal. Anthropic's documentation says a terminal session can't be sent the other way.

If the first computer will stay on and you only want to answer from somewhere else, Remote Control is the least work. The rules above come from Anthropic's [sessions documentation](https://code.claude.com/docs/en/sessions).

## Moving a session with Codecast

If you switch computers often, Codecast does the copying. Install it and sign in on each computer, and every session goes to one inbox that you open on the web, in the Mac app or on your iPhone.

To move a session, open it, click the computer's name in its header, and choose **Move to** under **Run on device**. The session stops on the first computer and continues on the second, in the same conversation.

![The menu in a conversation's header with Run on device, the laptop the session is running on, and Move to for two other machines](/documentation/remote-and-cloud-sessions/machine-menu.webp "The session is running on the laptop and can move to either of the other machines.")

- **The project folder:** if the second computer has no checkout of the repository, Codecast clones it from its git remote.
- **Uncommitted changes:** between your own computers they come along only if you turned on Rewind (**Settings → Daemon → Rewind**) and Codecast can confirm the repository is private. Push first if you aren't sure.
- **If the first computer is off:** choose the second one from the same menu. Codecast has the conversation already. Work you didn't push is still on the first computer.
- **A computer that is off can't receive a session.** Cloud machines you connected can be asleep, and wake for the move.

[Run sessions on other machines](/documentation/remote-and-cloud-sessions) covers cloud machines and moving many sessions at once. Codecast is free for individuals ([Pricing](/pricing)). For a single move, the copy above is enough.
