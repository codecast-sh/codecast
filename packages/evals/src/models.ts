// The model pins. Call surfaces run on the model prod calls with, imported
// from its one home, so a prod model change moves the evals with it.
export { CHEAP_MODEL as CALL_MODEL } from '../../convex/convex/lib/anthropic';
/** The Changes page's prose calls, from their one home (changesProse.ts reads it from the same leaf). */
export { PROSE_MODEL } from '../../convex/convex/lib/changesProseModel';
/** The session overview, from its one home. */
export { NARRATIVE_MODEL } from '../../convex/convex/lib/sessionNarrativeModel';
/** The line's server ground step (convex/lineGround.ts), from its one home. */
export { STRONG_MODEL, sendsThinkingOff } from '../../convex/convex/lib/anthropic';

/** Grades a reply against a freeze's criteria. Never changes with --model. */
export const JUDGE_MODEL = 'claude-sonnet-5-5';
/** Runs the agent surfaces when the production session's model is unknown: fixtures, and freezes whose capture read none. */
export const AGENT_MODEL = 'claude-sonnet-5-5';
/**
 * What a session prod launches with no --model runs on: the launching
 * person's Claude Code default (`"model": "opus"` in the founder's
 * ~/.claude/settings.json). `cast org review` spawns the analyzer that way
 * (orgInitRun.ts), so org-review replays on it. Move it when that default moves.
 */
export const PROD_DEFAULT_MODEL = 'claude-opus-5-5';
