// Quoting for a POSIX shell (sh, bash, zsh): a value printed for eval or
// $(…), a command line sh runs, or one a person copies.
import { shellQuote } from "@codecast/shared/contracts/shellWords";
export { shellArg } from "@codecast/shared/contracts/shellWords";
export { shellQuote };

// Only for fresh agent panes. Keep the login shell's functions and exports.
// Shells expand aliases while parsing the entire line, so defer parsing the
// launch until after unalias. Quote it as one argument to avoid expanding twice.
export function agentLaunchLine(command: string): string {
  return `\\unalias -a 2>/dev/null || true; \\eval ${shellQuote(command)}`;
}
