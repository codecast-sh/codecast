// The event filter `cast trigger add --on` and `cast trigger update --on` arm,
// built from the flag and its narrowing flags (--repo, --pr, --source). The
// `--on <event>` vocabulary lives in @codecast/shared/contracts so the CLI and
// the web trigger pages cannot drift apart; `cast trigger add -h` generates its
// list from it.
//
// --source is stored as typed here. The server resolves it when the trigger is
// saved (agentTasks storedEventFilter): a source name or src-N becomes the
// source's canonical name, and an unknown one is refused with the known ones
// listed, because a firing matches on the name and a wrong one never fires.
import {
  TRIGGER_EVENT_NAMES,
  TRIGGER_EVENT_SHORTHANDS,
  isCallTriggerEvent,
  isChatTriggerEvent,
  isIngestTriggerEvent,
  isImessageTriggerEvent,
  isMailTriggerEvent,
  isPageTriggerEvent,
  isPrTriggerEvent,
  type TriggerScopeFilter,
} from "@codecast/shared/contracts";
import type { Command } from "commander";
import { didYouMean, nearMatches } from "./commandSuggestion.js";

export interface EventFilterFlags {
  repo?: string;
  pr?: string;
  source?: string;
  channel?: string;
  page?: string;
  collection?: string;
  from?: string;
  mailThread?: string;
  lane?: string;
  chat?: string;
}

export const MAIL_FROM_HELP = "With --on mail: only mail from this sender: an address, @domain, or a word of their name or address. With --on imessage: only texts from this handle (a phone number or an email)";
export const IMESSAGE_CHAT_HELP = "With --on imessage: only texts in this chat, by its guid (iMessage;-;+1555... for a person, iMessage;+;chat... for a group)";
export const MAIL_THREAD_HELP = "With --on mail: only new mail in this thread (the id `whisk read` and `whisk ls` show)";
export const MAIL_LANE_HELP = "With --on mail: only mail Whisk files in this lane (primary, newsletters, notifications, receipts, ...)";

/** The mail and iMessage narrowing flags `cast trigger add` and `cast trigger update` both take. */
export function withMessageEventOptions(cmd: Command): Command {
  return cmd
    .option("--from <sender>", MAIL_FROM_HELP)
    .option("--mail-thread <id>", MAIL_THREAD_HELP)
    .option("--lane <lane>", MAIL_LANE_HELP)
    .option("--chat <guid>", IMESSAGE_CHAT_HELP);
}

function refuse(message: string): never {
  console.error(message);
  process.exit(1);
}

/**
 * The event filter a `--on` trigger arms.
 *
 * A pull request event is about one repository, and an unscoped trigger fires
 * for every repository the team has. Nobody standing in a checkout means that,
 * so the checkout's origin fills in --repo when the flag is absent. Pass
 * `--repo ""` to watch every repository on purpose.
 */
export async function buildEventFilter(
  eventName: string,
  opts: EventFilterFlags,
  checkoutRepository: () => Promise<string | undefined> = async () =>
    (await import("./prCommand.js")).readLocalGitContext().repository ?? undefined,
): Promise<TriggerScopeFilter> {
  const shorthand = TRIGGER_EVENT_SHORTHANDS[eventName];
  if (!shorthand) refuse(unknownEventMessage(eventName));

  const filter: TriggerScopeFilter = { ...shorthand };

  // A product event comes from one of the workspace's sources; --source
  // narrows it the way --repo narrows a pull request event.
  if (opts.source !== undefined) {
    if (!isIngestTriggerEvent(eventName)) refuse(`--source only narrows an event a source reports, and ${eventName} is not one.`);
    if (opts.source.trim()) filter.source = opts.source.trim();
  }

  // A chat event is about one channel, and must name it; the server resolves
  // "#name" or an id and refuses a channel the caller cannot read.
  if (opts.channel !== undefined && !isChatTriggerEvent(eventName)) refuse(`--channel only narrows a chat event, and ${eventName} is not one.`);
  if (isChatTriggerEvent(eventName)) {
    if (!opts.channel?.trim()) refuse(`${eventName} watches one channel: name it with --channel <#name|id> (cast chat channels lists them).`);
    filter.channel_id = opts.channel.trim();
  }

  // A page event is about one published page, and must name it; the server
  // resolves a slug, URL or path and refuses a page or collection the caller
  // cannot read. --collection narrows it to some of the page's collections.
  if ((opts.page !== undefined || opts.collection !== undefined) && !isPageTriggerEvent(eventName)) refuse(`--page and --collection only narrow a page event, and ${eventName} is not one.`);
  if (isPageTriggerEvent(eventName)) {
    if (!opts.page?.trim()) refuse(`${eventName} watches one page: name it with --page <slug|url|path> (cast publish ls lists yours).`);
    filter.page_id = opts.page.trim();
    const collections = (opts.collection ?? "").split(",").map((c) => c.trim()).filter(Boolean);
    if (collections.length) filter.collections = collections;
  }

  // A mail event is about the caller's own mail; --from, --mail-thread and
  // --lane narrow it. With none, every new incoming message fires.
  // An imessage event is about the caller's own texts; --from (a handle,
  // stored the way Messages stores it) and --chat (a chat guid) narrow it.
  if (isImessageTriggerEvent(eventName)) {
    if (opts.mailThread !== undefined || opts.lane !== undefined) refuse(`--mail-thread and --lane only narrow a mail event: ${eventName} takes --from <handle> and --chat <guid>.`);
    if (opts.from?.trim()) {
      const { canonicalAddress } = await import("@platform/imsg/messages");
      const handle = canonicalAddress(opts.from);
      if (!handle) refuse(`--from "${opts.from}" is not a phone number or an email address, which is what a text comes from.`);
      filter.from = handle;
    }
    if (opts.chat?.trim()) filter.chat = opts.chat.trim();
  } else {
    if (opts.chat !== undefined) refuse(`--chat only narrows an imessage event, and ${eventName} is not one.`);
    const mailFlags = { from: opts.from, thread: opts.mailThread, lane: opts.lane };
    if (Object.values(mailFlags).some((x) => x !== undefined) && !isMailTriggerEvent(eventName)) {
      refuse(`--from, --mail-thread and --lane only narrow a mail event, and ${eventName} is not one.`);
    }
    for (const [key, value] of Object.entries(mailFlags) as Array<[keyof typeof mailFlags, string | undefined]>) {
      if (value?.trim()) filter[key] = value.trim();
    }
  }

  if (opts.pr !== undefined) {
    if (!isPrTriggerEvent(eventName)) refuse(`--pr only narrows a pull request event, and ${eventName} is not one.`);
    const number = Number(opts.pr);
    if (!Number.isInteger(number) || number <= 0) refuse(`--pr wants a pull request number, got "${opts.pr}".`);
    filter.pr_number = number;
  }

  if (opts.repo && isChatTriggerEvent(eventName)) refuse(`--repo does not narrow ${eventName}: --channel does.`);
  if (opts.repo && isPageTriggerEvent(eventName)) refuse(`--repo does not narrow ${eventName}: --page does.`);
  if (opts.repo && isMailTriggerEvent(eventName)) refuse(`--repo does not narrow ${eventName}: --from, --mail-thread and --lane do.`);
  if (opts.repo && isImessageTriggerEvent(eventName)) refuse(`--repo does not narrow ${eventName}: --from and --chat do.`);
  if (opts.repo && isCallTriggerEvent(eventName)) refuse(`--repo does not narrow ${eventName}: it fires for every call you can read.`);

  const repository = opts.repo !== undefined ? opts.repo : isPrTriggerEvent(eventName) ? await checkoutRepository() : undefined;
  if (repository) filter.repository = repository;

  return filter;
}

/** The refusal for an --on word that is no event: the near match first, then every event. */
export function unknownEventMessage(eventName: string): string {
  const near = didYouMean(nearMatches(eventName, TRIGGER_EVENT_NAMES));
  return `Unknown event "${eventName}".${near ? ` ${near}` : ""} Events: ${TRIGGER_EVENT_NAMES.join(", ")}`;
}

/** The narrowing flag passed without --on, if any: it would be dropped. */
export function narrowingWithoutOn(opts: EventFilterFlags & { on?: string }): string | undefined {
  if (opts.on) return undefined;
  return opts.repo !== undefined ? "--repo" : opts.pr !== undefined ? "--pr" : opts.source !== undefined ? "--source" : opts.channel !== undefined ? "--channel" : opts.page !== undefined ? "--page" : opts.collection !== undefined ? "--collection" : opts.from !== undefined ? "--from" : opts.mailThread !== undefined ? "--mail-thread" : opts.lane !== undefined ? "--lane" : opts.chat !== undefined ? "--chat" : undefined;
}
