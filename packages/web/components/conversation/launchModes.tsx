"use client";

// How the composer draws a launch mode: its facts on hover, and the switch row it is inside the menu it belongs to.
import type { ReactNode } from "react";
import type { LaunchModeInfo } from "../../hooks/useLaunchModes";
import { DropdownMenuItem } from "../ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../ui/tooltip";

export function LaunchFacts({ info }: { info: LaunchModeInfo }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-meta">
      {info.facts.map((f) => (
        <div key={f.name} className="contents">
          <dt className="whitespace-nowrap text-sol-text">{f.name}</dt>
          <dd className="text-sol-text-muted">{f.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A mode's facts on hover or keyboard focus. The trigger is wrapped, never merged with: a menu trigger styles itself from
 *  its own data-state, which a tooltip on the same element would overwrite. */
export function LaunchFactsTip({ info, side = "right", children, className = "inline-flex min-w-0" }: { info: LaunchModeInfo | null; side?: "right" | "top"; children: ReactNode; className?: string }) {
  if (!info) return <>{children}</>;
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild><span className={className}>{children}</span></TooltipTrigger>
        <TooltipContent side={side} align="start" collisionPadding={8} className="z-[400] w-72 border border-sol-border bg-sol-bg p-3 text-sol-text shadow-xl modern:p-3" data-launch-facts>
          <div className={`mb-1.5 flex items-center gap-1.5 text-xs font-medium ${info.tone}`}><info.Icon className="h-3.5 w-3.5" />{info.label}</div>
          <LaunchFacts info={info} />
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/** A launch mode as a switch inside a menu. A press keeps the menu open, so what it changed above is seen. */
export function LaunchModeItem({ info, on, onToggle, id }: { info: LaunchModeInfo; on: boolean; onToggle: () => void; id: string }) {
  return (
    <LaunchFactsTip info={info} className="block">
      <DropdownMenuItem
        role="menuitemcheckbox"
        aria-checked={on}
        data-launch-mode={id}
        onSelect={(e) => { e.preventDefault(); onToggle(); }}
        className="flex items-center gap-2 text-xs"
      >
        <span className="w-3" />
        <info.Icon className={`h-3.5 w-3.5 shrink-0 ${on ? info.tone : "text-sol-text-dim"}`} />
        <span className={on ? `font-medium ${info.tone}` : ""}>{info.label}</span>
        <span className="ml-auto pl-3 text-meta text-sol-text-dim">{info.hint}</span>
        <span aria-hidden className={`relative h-4 w-7 shrink-0 rounded-full transition-colors ${info.tone} ${on ? info.track : "bg-sol-border/40"}`}>
          <span className={`absolute top-0.5 h-3 w-3 rounded-full transition-all ${on ? "left-3.5 bg-current" : "left-0.5 bg-sol-text-dim"}`} />
        </span>
      </DropdownMenuItem>
    </LaunchFactsTip>
  );
}
