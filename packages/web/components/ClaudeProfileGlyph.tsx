import { Cloud, Cpu, Flame, Globe, Plug, Server, Star, Zap } from "lucide-react";
import type { ClaudeProfileColor, ClaudeProfileIcon } from "@codecast/shared/contracts/claudeProfileLook";
import { AgentTypeIcon } from "./AgentTypeIcon";
import { colorClassMap } from "./TeamIcon";

const GENERIC: Record<Exclude<ClaudeProfileIcon, "claude" | "opencode">, React.ComponentType<{ className?: string }>> = {
  plug: Plug, cloud: Cloud, server: Server, globe: Globe, zap: Zap, star: Star, flame: Flame, cpu: Cpu,
};

/** A Claude provider profile's icon in its color. No color draws an agent mark
 *  in its own brand color and a generic icon in the surrounding ink. */
export function ClaudeProfileGlyph({ icon, color, className = "h-3.5 w-3.5" }: { icon: ClaudeProfileIcon; color?: ClaudeProfileColor | null; className?: string }) {
  const tone = color ? colorClassMap[color] : "";
  if (icon === "claude" || icon === "opencode") {
    return (
      <span aria-hidden className={`inline-flex shrink-0 ${tone}`}>
        <AgentTypeIcon agentType={icon === "claude" ? "claude_code" : "opencode"} mono={!!color} quiet className={className} />
      </span>
    );
  }
  const Icon = GENERIC[icon];
  return <Icon aria-hidden className={`shrink-0 ${tone} ${className}`} />;
}
