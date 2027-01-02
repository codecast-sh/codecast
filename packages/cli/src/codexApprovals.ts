// What Codex asks its client to approve, and the shape of each answer (codexAppServer.ts).

export interface ApprovalRequest {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
  /** Whether Codex still waits for this answer: it has not been answered, cleared, or lost with its server. */
  stillOpen: () => boolean;
}

export const APPROVAL_METHODS = new Set([
  "execCommandApproval",
  "applyPatchApproval",
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
  "item/tool/call",
]);

export function approvalResultForMethod(method: string, approved: boolean, params?: Record<string, unknown>): Record<string, unknown> {
  switch (method) {
    case "execCommandApproval":
    case "applyPatchApproval":
      return { decision: approved ? "approved" : "denied" };

    case "item/commandExecution/requestApproval":
      return { decision: approved ? "accept" : "decline" };

    case "item/fileChange/requestApproval":
      return { decision: approved ? "accept" : "decline" };

    case "item/permissions/requestApproval": {
      const requested = (params?.permissions || {}) as Record<string, unknown>;
      return approved
        ? { permissions: requested, scope: "session" }
        : { permissions: {}, scope: "turn" };
    }

    case "item/tool/requestUserInput":
      return { answers: {} };

    case "item/tool/call":
      return { contentItems: [], success: approved };

    default:
      return { decision: approved ? "approved" : "denied" };
  }
}
