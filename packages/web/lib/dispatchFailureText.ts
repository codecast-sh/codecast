import { dispatchRefusalReason } from "./dispatchRefusal";

/** What an action was refused, where that is not a session: dispatchRefusalReason reads every "Not authorized" as one. */
const REFUSED_THING: Record<string, string> = {
  renameTeam: "team", updateTeamIcon: "team", updateTeamTaskStatuses: "team", dispatchDeleteTeam: "team",
  updateTask: "task", updatePlan: "plan", updateProject: "project",
  updateDoc: "doc", moveDoc: "doc", pinDoc: "doc", archiveDoc: "doc",
};

// "Set session model didn't go through — not authorized". The command name
// rides convCommand's args; the reason is the last server refusal in the
// (possibly nested) error message, minus stack-frame and client-suffix noise.
// One wording for every surface that reports a lastDispatchFailure (the web's
// DispatchFailureToast in src/providers.tsx, the phone's lib/dispatchFailureNotice).
export function describeDispatchFailure(f: { action: string; args: unknown; message: string }): string {
  const command = f.action === "convCommand" && Array.isArray(f.args) ? String(f.args[1]) : f.action;
  const label = command
    .replace(/([A-Z])/g, " $1")
    .toLowerCase()
    .trim()
    .replace(/^./, (c) => c.toUpperCase());
  const friendly = dispatchRefusalReason(f.message);
  const thing = REFUSED_THING[f.action];
  return `${label} didn't go through — ${thing ? friendly.replace("access to that session", `access to that ${thing}`) : friendly}`;
}
