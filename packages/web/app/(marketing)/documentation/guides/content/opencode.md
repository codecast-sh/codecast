OpenCode is an open source coding agent that runs in your terminal. Codecast reads OpenCode's own session store, so a session you run in the OpenCode TUI shows up in Codecast with no plugin and no change to your OpenCode setup. From there you can read it, reply to it and search it from the desktop app, the web or your phone, beside every other agent you use.

We checked this on November 9, 2026 with OpenCode 1.18.31 on a Mac. The session appeared in Codecast two seconds after the first prompt was sent, and a follow up typed in the Codecast app ran in OpenCode and came back.

![The OpenCode TUI: a request to add retry backoff to the webhook sender, the edit and a test run](/documentation/opencode/opencode-tui.webp "A session in the OpenCode TUI.")

![The same session in Codecast: the request, OpenCode's reads, edit and commands, the diff and the answer](/documentation/opencode/codecast-session.webp "The same session in Codecast. Edits show as diffs, and each command opens to its output.")

## Set it up

1. Install Codecast on the machine where you run OpenCode and sign in ([Download](/download)).
2. Keep using OpenCode as you do now.

There is nothing to install into OpenCode. The first time Codecast runs it also picks up the OpenCode sessions you ran before, so your history comes in too.

## What shows up in Codecast

Each OpenCode session becomes one conversation in your inbox, under the folder it ran in, with an OpenCode badge and the model name in its header. Inside it you see your prompts, OpenCode's replies, its reasoning and every tool call: files read, edits drawn as diffs, and shell commands you can open to see the output. Codecast titles the session from what it was about, and the header counts the files it changed.

## Reply from the app or your phone

Type in the message box at the bottom of an OpenCode conversation and Codecast delivers it to OpenCode on your machine. If no OpenCode process is attached to that session, Codecast starts one in the background, sends your message, and the reply streams back into the conversation.

![An OpenCode conversation in Codecast with a second message sent from the app and OpenCode's edit in reply](/documentation/opencode/codecast-follow-up.webp "The second message was typed in Codecast. OpenCode ran it on the laptop and answered within a minute.")

An OpenCode TUI you still have open on that session does not redraw with turns sent from Codecast. Reopen the session there and they are all in it.

We sent the follow up above from the web app. The phone app sends messages the same way, but we have not tried it with OpenCode.

## Start an OpenCode session from Codecast

Click **New** in the header and choose **Session**, pick the folder, and choose **OpenCode** in the agent menu under the message box. The model menu beside it offers OpenCode's default or a model you pick. Codecast starts OpenCode in that folder on the machine you choose and sends your first message.

![The new session box with OpenCode chosen as the agent, the folder and the machine it will run on](/documentation/opencode/codecast-new-session.webp "OpenCode in the agent menu of a new session.")

## What you get on top of OpenCode

- **Every agent in one inbox.** OpenCode sessions sit beside Claude Code, Codex, Cursor, Gemini, pi and Grok sessions, on every machine you use.
- **Search across all of it.** Find the session where something was decided, whichever agent ran it. See [Search sessions across machines](/documentation/search-sessions-across-machines).
- **Context from past sessions.** A new OpenCode session can start with pointers to recent related sessions. [Memory](/documentation/memory) explains how agents read earlier work.
- **A link for any session.** Share a whole session or a few messages with someone who does not use OpenCode. See [Share a session](/documentation/share-a-session).
- **Code traced to its conversation.** Find [which session wrote a line](/documentation/which-session-wrote-this-line), including lines OpenCode wrote.
- **A team view when you want one.** Share the repository with a Codecast team and teammates can read your OpenCode sessions at the level you choose. [Team sessions](/documentation/team-sessions) covers the settings.

## Fork, switch and hand off

The command palette on any session has **Fork session as…**, **Switch agent…** and **Hand off to…**, and OpenCode is one of the choices. Moving a Claude Code or Codex session to OpenCode creates a new OpenCode session in the same folder with the conversation so far, so OpenCode continues where the other agent stopped. Forking an OpenCode session uses OpenCode's own fork, which Codecast runs in the background when OpenCode is installed.

We have not tested fork, switch or hand off with OpenCode for this guide.

## Keep a second OpenCode login apart

If you have more than one OpenCode login on a machine, a work key and a personal one for instance, give each its own profile. A profile is a separate OpenCode setup under Codecast's folder, with its own logins and config, so signing in to one never touches the others or your normal OpenCode.

```
cast opencode profile add work
cast opencode profile list
cast opencode profile remove work
```

`add` creates the profile and runs OpenCode's own `auth login` in your terminal. You type the key into OpenCode's prompt, so it never passes through Codecast. Profiles need OpenCode v2, and on v1 the command stops and asks you to update OpenCode. `list` shows each profile with the number of models its config names. `remove` asks before it deletes the profile's folder and its login, and `--yes` skips the question. Run from a script with no terminal, it needs `--yes`. It refuses while a session is running in the profile. Where Codecast cannot check for one (on Windows, or when the check itself fails), it also needs `--force`. A profile name is lowercase letters, digits, dots, dashes and underscores.

To start a session in a profile, pick OpenCode in the new session box and open its model menu. It lists the machine's profiles as rows, each with its models. Pick one before you send the first message. The menu shows these rows on a machine that can launch profiles, to the person running the session. On the phone, the model row of the new session sheet has the same choice. The commands above create and manage profiles. A session that carries a profile starts, resumes and takes your replies under it, on the machine that has the profile, and never falls back to your normal OpenCode login if the profile is missing. Codecast stops with a message instead, and tells you to update OpenCode if it is older than v2. The same goes for a session of a profile you have since removed, once Codecast has seen the session in that profile. Codecast records the profile on every session it finds in a profile's store. Such a session is not resumed on your normal login, so restore the profile or start a new session. Forking, rebuilding, handing off or switching the agent of a profile session is refused for now.

### What a profile sees

A profile starts with no OpenCode login and no OpenCode config of its own. OpenCode runs in it with its data, config and state folders inside the profile, so it never opens the ones under `~/.config/opencode` and `~/.local/share/opencode`.

The environment is a short list. A profile gets `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, the terminal and locale settings, the temp folders, `XDG_RUNTIME_DIR` and `XDG_CACHE_HOME`, the proxy and certificate settings, `SSH_AUTH_SOCK`, `DISPLAY`, `WAYLAND_DISPLAY` and `BROWSER`, and on Windows the handful of variables a process needs to start. Every other variable is left out, so a provider key or token set in your shell, such as `OPENROUTER_API_KEY`, `AWS_BEARER_TOKEN_BEDROCK` or `COPILOT_GITHUB_TOKEN`, never reaches OpenCode, and neither does an `OPENCODE_` setting. The AWS config and credentials files and the gcloud config folder are pointed into the profile's folder, so OpenCode looks for AWS and gcloud credentials there and not in `~/.aws` or `~/.config/gcloud`.

A profile still sees some things on your machine, because OpenCode looks for them itself:

- `HOME` stays your home folder. OpenCode walks up from the folder you start it in and reads the `.opencode` folder and the `opencode.json` or `opencode.jsonc` file in each parent. Started anywhere under your home folder, that includes `~/.opencode` and `~/opencode.json`, along with the `.opencode` and `opencode.json` of the project itself.
- OpenCode also reads `~/.claude` and `~/.agents`, and the same two folders in each parent of the working folder.
- The machine-wide OpenCode policy applies to every profile. It is read from `/etc/opencode` on Linux, from `/Library/Application Support/opencode` and the managed preferences plist `/Library/Managed Preferences/ai.opencode.managed.plist` on macOS, and from `C:\ProgramData\opencode` and the `HKLM\SOFTWARE\Policies\opencode` registry key on Windows.

Anything in those places reaches the profile. Starting OpenCode from a folder outside your home folder avoids `~/.opencode` and `~/opencode.json`. The others are read wherever it starts.

The variables a profile keeps also carry what they point to:

- `SSH_AUTH_SOCK` gives it your SSH agent, so it can use the keys the agent holds.
- A proxy variable that has a user name and password in its address gives it that login.
- `XDG_RUNTIME_DIR` is the folder of per-user sockets on Linux, such as the gpg-agent and the desktop session bus.
- `DISPLAY`, `WAYLAND_DISPLAY` and `BROWSER` let `auth login` open your browser. Without them it would ask you to paste the address by hand.
- On a cloud VM, OpenCode's Amazon Bedrock sign-in can use the VM's instance role. It asks the AWS default credential chain, which includes the instance metadata service, and that service answers any process on the VM.

`HOME` is your home folder, so a session started under a profile also reads the dotfiles there that tools look for on their own. A `git` it runs uses the credential helpers in `~/.gitconfig`, and a `curl` or `git` over HTTP can read `~/.netrc`. Package managers read `~/.npmrc`, and `docker`, `kubectl` and `az` read the logins in `~/.docker`, `~/.kube` and `~/.azure`. The profile keeps these apart from OpenCode's own logins, but not from the commands OpenCode runs, so keep a work profile's folder on a machine where those files are the ones you want it to use. The same goes for your shell's startup files: OpenCode itself starts with a clean environment, but the shell its tool runs commands in reads `~/.zshenv` (your `ZDOTDIR` is kept) and your other rc files, and a provider key exported there reaches those commands.

To give a profile your agents, MCP servers or plugins, link them into its config folder. When `add` finishes it prints the profile's folder, which is `~/.codecast/opencode-profiles/work` for the profile above. Its OpenCode config lives in `config/opencode` inside it.

```
ln -s ~/.config/opencode/agents ~/.codecast/opencode-profiles/work/config/opencode/agents
ln -s ~/.config/opencode/opencode.json ~/.codecast/opencode-profiles/work/config/opencode/opencode.json
```

A linked `opencode.json` brings every MCP server and plugin it lists. If it holds an `apiKey`, the profile uses that key, so link it only into a profile that should run on the same key. `remove` deletes the links in a profile and leaves the files they point at.

## Requirements and limits

- OpenCode 1.2 or newer. Those versions keep sessions in a SQLite database (`~/.local/share/opencode/opencode.db`), which Codecast reads without writing to and checks every two seconds. Older builds that stored sessions as JSON files are not read.
- Codecast has to run on the machine where OpenCode runs. Sessions on another machine appear once Codecast is installed there too.
- OpenCode keeps its own model and provider setup. Codecast does not hold your OpenCode keys.
