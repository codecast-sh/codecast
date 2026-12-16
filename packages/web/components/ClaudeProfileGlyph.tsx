import { Cloud, Cpu, Flame, Globe, Plug, Server, Star, Zap } from "lucide-react";
import { KIMI_MARK_PATH, type ClaudeProfileColor, type ClaudeProfileIcon } from "@codecast/shared/contracts/claudeProfileLook";
import { AgentTypeIcon } from "./AgentTypeIcon";
import { colorClassMap } from "./TeamIcon";

const GENERIC: Record<Exclude<ClaudeProfileIcon, "claude" | "opencode" | "kimi">, React.ComponentType<{ className?: string }>> = {
  plug: Plug, cloud: Cloud, server: Server, globe: Globe, zap: Zap, star: Star, flame: Flame, cpu: Cpu,
};

/** A Claude provider profile's icon in its color. No color draws the Claude and
 *  OpenCode marks in their brand colors, and Kimi's monogram and the generic
 *  icons in the surrounding ink. */
export function ClaudeProfileGlyph({ icon, color, mono = false, className = "h-3.5 w-3.5" }: { icon: ClaudeProfileIcon; color?: ClaudeProfileColor | null; /** Draw in the surrounding ink (currentColor), color or no: inside a tile already tinted. */ mono?: boolean; className?: string }) {
  const tone = color && !mono ? colorClassMap[color] : "";
  if (icon === "claude" || icon === "opencode") {
    return (
      <span aria-hidden className={`inline-flex shrink-0 ${tone}`}>
        <AgentTypeIcon agentType={icon === "claude" ? "claude_code" : "opencode"} mono={!!color || mono} quiet className={className} />
      </span>
    );
  }
  if (icon === "kimi") {
    return (
      <svg aria-hidden viewBox="0 0 24 24" fill="currentColor" className={`shrink-0 ${tone} ${className}`}>
        <path d={KIMI_MARK_PATH} />
      </svg>
    );
  }
  const Icon = GENERIC[icon];
  return <Icon aria-hidden className={`shrink-0 ${tone} ${className}`} />;
}
