// What the pass leaves alone (lib/priorityPass mergePriorities): a priority its
// person or its orchestrator holds. Pure.
import { personHeld } from "@codecast/shared/contracts/priorities";

/**
 * A priority the pass writes nothing of but its place and what is filed under
 * it: the person holds it (personHeld), its orchestrator runs it, or it is
 * evaluating, which its orchestrator or its path settles. Its status, words and
 * links stay, nothing moves off it, and it merges with nothing. The words of
 * one marked needs_rewrite are still written again.
 */
export const passHeld = (p: Parameters<typeof personHeld>[0] & { session_run?: boolean }): boolean => personHeld(p) || !!p.session_run || p.status === "evaluating";
