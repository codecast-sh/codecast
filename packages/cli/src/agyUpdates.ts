/**
 * The Antigravity CLI (`agy`) replaces itself in the background: most starts, a sign-in check or a model listing
 * included, look for a newer version and write it beside the old one, several hundred megabytes at a time. A machine
 * whose whole host is on the never-touch list (workspace/treePolicy.ts) keeps what it has, so there codecast starts agy
 * with its updates off. Every start gets that from here:
 *
 *   - a child process, through proc.ts, whoever calls it;
 *   - a line typed into a pane, through agentEnvScrub (agentEnv.ts) or agyEnvWords;
 *   - a script run on another machine, through AGY_NO_UPDATES_SH, which asks that machine's own list.
 *
 * agyUpdates.guard.test.ts holds every launching place to one of these. The list is read at each start, so a hold set
 * or lifted while the service runs counts from the next one.
 */

import { hostHeldReason } from "./workspace/treePolicy.js";

/** agy's own switch. Older versions take only the exact value "true"; newer ones also "1" and "on". */
export const AGY_NO_UPDATES_VAR = "AGY_CLI_DISABLE_AUTO_UPDATE";

/** What a start of agy adds to its environment here: the switch while the whole host is held, or while the list cannot be read; else nothing. */
export const agyEnv = (): Record<string, string> => (hostHeldReason() ? { [AGY_NO_UPDATES_VAR]: "true" } : {});

/** agyEnv as `NAME=value` words for an `env` command line. */
export const agyEnvWords = (): string[] => Object.entries(agyEnv()).map(([k, v]) => `${k}=${v}`);

const LIST_SH = '"${CODECAST_DIR:-$HOME/.codecast}/host-trees.json"';

/**
 * agyEnv for a script that runs on another machine. A shell cannot read the list, so any list at all turns the updates
 * off for what the script starts, which is a version probe or an install.
 */
export const AGY_NO_UPDATES_SH = `if [ -e ${LIST_SH} ]; then export ${AGY_NO_UPDATES_VAR}=true; fi`;

/** True in a script on a machine with a list and any file, a broken one included, where agy's installer writes: that file stays. */
export const AGY_INSTALL_KEPT_SH = `{ [ -e ${LIST_SH} ] && { [ -e "$HOME/.local/bin/agy" ] || [ -L "$HOME/.local/bin/agy" ]; }; }`;
