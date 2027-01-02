import type { Message } from "../hooks/useConversationMessages";
import { classifyUserMessage, isHiddenStubMessage, shownContent, stripSystemTags } from "../components/conversation/classify";
import type { Message as ConvMessage, UserMessageKind } from "../components/conversation/types";

// One message as the card shows it, through the conversation view's own
// classifier and blocks (components/conversation): a person's words are the
// same blue UserPrompt bubble, another session's send the same
// SessionMessageBlock, the agent's text the same AssistantBlock with its
// collapse and fullscreen controls. Rows the conversation draws as chrome
// (commands, dividers, notifications) stay out of the card; a run of
// tool-only turns folds into one count.
export type SessionRow =
  | { key: string; role: "user"; msg: ConvMessage; kind: UserMessageKind }
  | { key: string; role: "assistant"; msg?: ConvMessage; tools: number; first: boolean };

export function toRows(messages: Message[], agentType?: string): SessionRow[] {
  const rows: SessionRow[] = [];
  let prev: ConvMessage | null = null;
  for (const raw of messages) {
    const m = raw as ConvMessage;
    const immediatePrev = prev;
    prev = m;
    const key = m._id;
    if (m.role === "user") {
      const kind = classifyUserMessage(m, agentType, immediatePrev);
      if (kind.kind === "normal" || kind.kind === "direct_user" || kind.kind === "decision_answer" || kind.kind === "session_message") {
        rows.push({ key, role: "user", msg: m, kind });
      }
    } else if (m.role === "assistant" && !isHiddenStubMessage(m)) {
      const hasText = !!stripSystemTags(shownContent(m) ?? "").trim() || !!m.images?.length;
      const tools = m.tool_calls?.length ?? 0;
      if (!hasText && !tools) continue;
      const last = rows[rows.length - 1];
      // "12 tool calls" reads as work done; twelve bare rows would push the
      // text out of the window.
      if (!hasText && last && last.role === "assistant" && !last.msg) {
        last.tools += tools;
        continue;
      }
      rows.push({ key, role: "assistant", msg: hasText ? m : undefined, tools, first: !last || last.role !== "assistant" });
    }
  }
  return rows;
}
