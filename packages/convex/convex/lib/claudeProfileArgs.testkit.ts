// A type test, compiled by the convex typecheck (test files are not): a resume
// takes the whole conversation row, so a partial row cannot compile. An absent
// claude_profile reads as "none", and a partial row would tell the daemon the
// session's profile is gone. tsc fails on an unused @ts-expect-error.
import { claudeProfileResumeArgs } from "./claudeProfileArgs";

const partial = { agent_type: "claude_code" as const };
// @ts-expect-error a Pick of a conversation is not a conversation
export const refused = () => claudeProfileResumeArgs(partial, "u" as any);
