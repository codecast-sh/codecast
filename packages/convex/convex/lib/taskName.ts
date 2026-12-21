// How a task is named in a session's line: its id and, when it has one, its title.
import { inlineForeignText } from "@codecast/shared/contracts";
import type { Doc } from "../_generated/dataModel";

/** The task as a wake names it. Its title is foreign text in another
 *  session's prompt, so it stays one escaped line. */
export const taskName = (task: Pick<Doc<"tasks">, "short_id" | "title">) => `${task.short_id}${task.title ? ` ("${inlineForeignText(task.title).replace(/"/g, "'").slice(0, 80)}")` : ""}`;
