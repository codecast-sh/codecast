// Brainstorm on web: the docked new-session composer, prefilled with
// lib/priorityBrainstorm's prompt, so the page stays usable beside it. The
// phone opens its own composer with the same prompt.
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { useInboxStore } from "../store/inboxStore";
import { brainstormPrompt } from "./priorityBrainstorm";

export const openBrainstorm = (row: Pick<PriorityRow, "short_id">, stepKey?: string) =>
  useInboxStore.getState().openCompose(brainstormPrompt(row, stepKey), undefined, { dock: true });
