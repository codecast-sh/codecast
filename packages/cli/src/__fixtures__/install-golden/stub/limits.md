
## Usage limits

A usage limit stops one account, not the task: `cast usage --all` shows the Claude pool's headroom. With recovery on, codecast continues parked sessions itself (auto-switch to the roomiest account, or resume at reset); with it off, the default, they wait. So never wind down or stop near a limit, even when Claude Code asks you to checkpoint: you park and come back. A subagent or workflow agent that returns a limit error stopped on the account, not its task: run that work again. Sessions you lead never wait for a reset while a Claude account has headroom: `cast accounts use <target> --continue --yes --include-subagents`, from any machine, moves every parked session onto it, workers included, and running ones are unaffected. Wait only when `cast usage --all` shows every Claude account spent. A one-line `cast state` is welcome, stopping is not. A program that must outlive a switch or restart goes in its own tmux session.
<!-- cast @VERSION@ -->
<!-- /codecast-limits -->
