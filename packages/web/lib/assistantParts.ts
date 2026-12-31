import { isAskTool } from "@codecast/shared/render";
import { stripSystemTags } from "../components/conversation/classify";
import type { Message } from "../components/conversation/types";
import { safeString } from "./conversationFormat";

type AssistantSource = Pick<Message, "content" | "thinking" | "images"> & { toolCalls?: Message["tool_calls"] };

/**
 * What an assistant message has to draw. AssistantBlock draws by this, and the
 * transcript asks it which rows draw nothing, so the two always agree.
 */
export function assistantParts({ content, thinking, toolCalls, images }: AssistantSource, showThinking: boolean) {
  const hasToolCalls = !!toolCalls && toolCalls.length > 0;
  // The question card carries its own words.
  const onlyAskUser = hasToolCalls && toolCalls!.every((tc) => isAskTool(tc.name));
  const hasContent = !!content && stripSystemTags(safeString(content)).trim().length > 0 && !onlyAskUser;
  const visibleThinking = showThinking && !!thinking && thinking.trim().length > 0;
  // A tool's own image draws with the tool.
  const hasImages = images?.some((img) => !img.tool_use_id) ?? false;
  return { hasContent, visibleThinking, hasToolCalls, hasImages, visible: hasContent || visibleThinking || hasToolCalls || hasImages };
}
