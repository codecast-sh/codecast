"use client";
// Fire and forget (docs/architecture/fire-and-forget.md): Ship it is a way of sending, so it is the send button's own mode.
// Picked, the send starts a session that makes the change, ships it through the project's default flow to production and
// stays out of every list; it comes back only when it needs the person. The start is lib/fireAndForget, the send gate
// hooks/useFireAndForget.
import { ArrowUp, ChevronDown } from "lucide-react";
import { useInboxStore } from "../store/inboxStore";
import { useFireAndForgetOn } from "../hooks/useFireAndForget";
import { useT } from "../hooks/useI18n";
import { isConvexId } from "../lib/entityLinks";
import { useShipInfo } from "../hooks/useLaunchModes";
import { LaunchFactsTip } from "./conversation/launchModes";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu";

/** The caret beside the new-session composer's send button. Shown only before the session exists. */
export function NewSessionSendMenu({ stubId }: { stubId: string }) {
  const t = useT();
  const on = useFireAndForgetOn(stubId);
  const ship = useShipInfo();
  if (isConvexId(stubId)) return null;
  const pick = (next: boolean) => { if (next !== on) useInboxStore.getState().setStubFireAndForget(stubId, next); };
  const dot = (lit: boolean) => <span className={`w-3 text-center ${lit ? "text-sol-cyan" : "text-transparent"}`}>●</span>;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-send-menu={on ? "ship" : "send"} aria-label={t("How to send")} className={`flex h-8 w-5 items-center justify-center rounded-md transition-colors hover:bg-sol-bg/60 ${on ? "text-sol-violet" : "text-sol-text-dim hover:text-sol-text"}`}>
          <ChevronDown className="h-3 w-3" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[13rem]">
        <DropdownMenuItem role="menuitemradio" aria-checked={!on} data-send-mode="send" onSelect={() => pick(false)} className="flex items-center gap-2 text-xs">
          {dot(!on)}<ArrowUp className="h-3.5 w-3.5 text-sol-text-dim" />{t("Send")}
        </DropdownMenuItem>
        <LaunchFactsTip info={ship} className="block">
          <DropdownMenuItem role="menuitemradio" aria-checked={on} data-send-mode="ship" onSelect={() => pick(true)} className="flex items-center gap-2 text-xs">
            {dot(on)}<ship.Icon className={`h-3.5 w-3.5 ${on ? ship.tone : "text-sol-text-dim"}`} />{ship.label}
            <span className="ml-auto pl-3 text-meta text-sol-text-dim">{ship.hint}</span>
          </DropdownMenuItem>
        </LaunchFactsTip>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
