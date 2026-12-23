import type { Comment } from "./commentThread";
import { conversationRows } from "./conversationRows";

export function conversationCommentRows(rows: Record<string, Comment>, conversationId: string | undefined): Comment[] {
  return conversationRows(rows, conversationId);
}
