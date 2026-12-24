import type { Message } from "./inboxStore";

/** Whether the server's copy of a row differs from the local one in what a
 *  transcript draws from it. */
export function serverRowChanged(local: Message, server: Message): boolean {
  return local.content !== server.content
    || local.thinking !== server.thinking
    || local.subtype !== server.subtype
    || JSON.stringify(local.tool_calls ?? null) !== JSON.stringify(server.tool_calls ?? null)
    || JSON.stringify(local.tool_results ?? null) !== JSON.stringify(server.tool_results ?? null)
    || JSON.stringify(local.images ?? null) !== JSON.stringify(server.images ?? null)
    || JSON.stringify((local as any).files ?? null) !== JSON.stringify((server as any).files ?? null);
}
