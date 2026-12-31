Claude Code deletes a session's transcript once it is more than 30 days old. To keep sessions longer, set `cleanupPeriodDays` in `~/.claude/settings.json` to a large number:

```json
{
  "cleanupPeriodDays": 3650
}
```

That keeps them for about ten years. If the file already has settings in it, add the line beside them and keep the JSON valid. The details below come from Anthropic's documentation, read on December 29, 2026.

## What the setting does

- **The default is 30 days and the minimum is 1.** Setting `0` does not mean "keep forever". It fails validation, so use a large number.
- **The deletion runs in the background after a session starts**, and shows no message. A session you haven't used for longer than the period stops appearing in `/resume`.
- **It covers more than transcripts.** The same period applies to saved plans, debug logs, large pastes and the file snapshots that checkpoints restore from. A longer period uses more disk.
- **It applies to one computer.** Set it on every machine you run Claude Code on, cloud machines included.

Transcripts are plain text files under `~/.claude/projects/`, and they can hold anything Claude read or printed, so keeping them longer keeps that too. Anthropic's [settings reference](https://code.claude.com/docs/en/settings-reference#cleanupperioddays) and [list of what is cleaned up](https://code.claude.com/docs/en/claude-directory#cleaned-up-automatically) have the full detail.

## If sessions still disappear

Another settings file may be overriding yours. Claude Code takes the value from the highest of these that sets it: your organization's managed settings, a `--settings` flag, the project's `.claude/settings.local.json`, the project's `.claude/settings.json`, then your own `~/.claude/settings.json`. Look for `cleanupPeriodDays` in the project's two files first.

Run `/status` as well. It warns you when a settings file can't be read.

## Sessions from the Claude desktop app

Claude Code keeps the transcripts of sessions you started or last continued in the Code tab of Claude Desktop at any age, unless your organization's settings say otherwise. `desktopSessionCleanupPeriodDays` puts a limit on those if you want one.

## Getting back a session that was already deleted

Changing the setting doesn't bring back what is gone. Two places to look:

- **A backup of your home folder**, such as Time Machine. Put the session's `.jsonl` file back in the same folder under `~/.claude/projects/`. Set the longer period first, or the next cleanup can remove the file again.
- **`~/.claude/history.jsonl`**, which normally outlives the cleanup. It holds the prompts you typed, with the time and the project, and none of Claude's replies.

## Keeping a copy off the computer

The setting protects sessions from the cleanup. It doesn't help when a laptop is lost or a cloud machine is shut down, because the files are still only on that disk.

Codecast keeps a second copy. A small program on each computer sends every session to your account as it happens, and when you first connect a computer it also sends the sessions still on its disk. When Claude Code later deletes its file, the copy in Codecast stays until you delete it.

![The search page with the query "webhook retry" and sessions with the matching messages highlighted](/documentation/search-sessions-across-machines/search.webp "Past sessions from every connected computer, in one search.")

- **Reading an old session:** open it on the web, in the Mac app or on your iPhone, with its commands and file changes.
- **Finding one:** search covers every message from the last 30 days. Older sessions match by title and summary only ([Search your history](/documentation/search-sessions-across-machines)).
- **Continuing one:** send it a message. If the local file is gone, Codecast writes a new one from its copy and resumes the session from that, on a connected computer that has the project folder. In a very long session Claude gets the recent part of the conversation, and the full history stays readable in Codecast.

A session that was deleted before you connected the computer can't be recovered this way. Codecast is free for individuals ([Pricing](/pricing)). If you use one computer and back it up, the setting on its own is enough.
