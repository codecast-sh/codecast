// dispatch.ts: what a convCommand's patch may write before the command runs.

// The row fields reconfigureSession writes from its own args. The web paints
// them in the command's draft, so they ride its patch too; the command reads the
// row as it was before the call (a folder move, a profile change), so they land
// only through it, and a refusal leaves them as they were.
const RECONFIGURE_WRITES = ["project_path", "git_root", "claude_profile", "claude_profile_model", "codex_profile", "codex_profile_model", "opencode_profile", "opencode_profile_model", "model", "effort", "agent_type"];

export function withoutCommandWrites(action: string, actionArgs: unknown, patches: any): any {
  if (action !== "convCommand" || !Array.isArray(actionArgs) || actionArgs[1] !== "reconfigureSession") return patches;
  const convId = actionArgs[0];
  const fields = typeof convId === "string" ? patches?.conversations?.[convId] : undefined;
  if (!fields || typeof fields !== "object") return patches;
  const kept = Object.fromEntries(Object.entries(fields).filter(([k]) => !RECONFIGURE_WRITES.includes(k)));
  const { [convId]: _row, ...others } = patches.conversations;
  return { ...patches, conversations: Object.keys(kept).length > 0 ? { ...others, [convId]: kept } : others };
}
