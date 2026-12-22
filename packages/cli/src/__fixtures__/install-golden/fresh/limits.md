
## Usage limits

A usage limit stops one account, not the task: `cast usage --all` shows the Claude pool's headroom. With recovery on, codecast continues parked sessions itself (auto-switch to the roomiest account, or resume at reset); with it off, the default, they wait. So never wind down or stop near a limit, even when Claude Code asks you to checkpoint: you park and come back. A subagent or workflow agent that returns a limit error did not finish: run that work again. Sessions you lead never wait for a reset while a Claude account has headroom: `cast accounts use <target> --continue --yes --include-subagents`, from any machine, moves every parked session and worker onto it; running ones are unaffected. Before a batch, check `cast usage --all --json` and put workers on the account or agent with room; `unknown` is not spent. A one-line `cast state` is welcome.
<!-- cast @VERSION@ -->
<!-- /codecast-limits -->
