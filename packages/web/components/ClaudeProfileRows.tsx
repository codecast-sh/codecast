import { DropdownMenuItem, DropdownMenuLabel } from "./ui/dropdown-menu";
import { ClaudeProfileGlyph } from "./ClaudeProfileGlyph";
import { claudeProfileModelLabel, type ResolvedClaudeProfileLook } from "@codecast/shared/contracts/claudeProfileLook";
import type { ClaudeProfilePick } from "../lib/claudeProfilePick";

/** What the new-session picker offers on one machine for an agent with
 *  profiles (Claude Code, Codex): the profiles it can start (looks resolved)
 *  and the one this session is set to. */
export interface ClaudeProfileScope {
  profiles: Array<ResolvedClaudeProfileLook & { models: Array<{ id: string; name?: string }> }>;
  /** The chosen profile's id, null for the default account. */
  profile: string | null;
  /** The chosen model's id within that profile, null for the profile's own default. */
  model: string | null;
  onPick: (pick: ClaudeProfilePick) => void;
  /** The profile can't be changed here (its daemon can't follow a change): show it and its models only. */
  locked?: boolean;
  /** Nothing about the profile can be picked, its model included (a Codex session the server already has): the rows show what runs and take no pick. */
  readOnly?: boolean;
}

const Dot = ({ on }: { on: boolean }) => <span className={`w-3 text-center text-xs ${on ? "text-sol-cyan" : "text-transparent"}`}>●</span>;

/** Default and each profile on the machine, as rows above the model list. */
export function ClaudeProfileRows({ scope, keepOpen }: { scope: ClaudeProfileScope; keepOpen?: boolean }) {
  const pick = (e: Event, next: ClaudeProfilePick) => {
    if (keepOpen) e.preventDefault();
    scope.onPick(next);
  };
  return (
    <>
      <DropdownMenuLabel className="text-mark uppercase tracking-wider text-sol-text-dim">Profile</DropdownMenuLabel>
      <DropdownMenuItem onSelect={(e) => { if (scope.profile) pick(e, { profile: null, model: null }); else if (keepOpen) e.preventDefault(); }} className="flex items-center gap-2">
        <Dot on={!scope.profile} />
        <span className={`text-xs ${!scope.profile ? "text-sol-text font-medium" : "text-sol-text-secondary"}`}>Default</span>
      </DropdownMenuItem>
      {scope.profiles.map((p) => (
        <DropdownMenuItem
          key={p.id}
          onSelect={(e) => { if (scope.profile !== p.id) pick(e, { profile: p.id, model: null }); else if (keepOpen) e.preventDefault(); }}
          className="flex items-center gap-2"
        >
          <Dot on={scope.profile === p.id} />
          <ClaudeProfileGlyph icon={p.icon} color={p.color} />
          <span className={`min-w-0 truncate text-xs ${scope.profile === p.id ? "text-sol-text font-medium" : "text-sol-text-secondary"}`}>{p.name}</span>
          {p.name !== p.id && <span className="ml-auto truncate font-mono text-meta text-sol-text-dim">{p.id}</span>}
        </DropdownMenuItem>
      ))}
    </>
  );
}

/** The chosen profile's own models, by id with the display name beside it. */
export function ClaudeProfileModelRows({ scope, keepOpen }: { scope: ClaudeProfileScope; keepOpen?: boolean }) {
  const profile = scope.profiles.find((p) => p.id === scope.profile);
  if (!profile) return null;
  const choose = (e: Event, model: string | null) => {
    if (keepOpen) e.preventDefault();
    if (model !== scope.model) scope.onPick({ profile: profile.id, model });
  };
  if (scope.readOnly) {
    const running = profile.models.find((m) => m.id === scope.model);
    const { id, name } = running ? claudeProfileModelLabel(running) : { id: scope.model, name: null };
    return (
      <>
        <DropdownMenuLabel className="text-mark uppercase tracking-wider text-sol-text-dim">Model</DropdownMenuLabel>
        <DropdownMenuItem disabled data-profile-locked className="flex items-center gap-2">
          <Dot on />
          <span className="min-w-0 truncate font-mono text-xs text-sol-text font-medium">{id ?? "Default"}</span>
          {name && <span className="ml-auto truncate text-meta text-sol-text-dim">{name}</span>}
        </DropdownMenuItem>
      </>
    );
  }
  return (
    <>
      <DropdownMenuLabel className="text-mark uppercase tracking-wider text-sol-text-dim">Model</DropdownMenuLabel>
      <DropdownMenuItem onSelect={(e) => choose(e, null)} className="flex items-center gap-2">
        <Dot on={!scope.model} />
        <span className={`text-xs ${!scope.model ? "text-sol-text font-medium" : "text-sol-text-secondary"}`}>Default</span>
      </DropdownMenuItem>
      {profile.models.map((m) => {
        const { id, name } = claudeProfileModelLabel(m);
        return (
          <DropdownMenuItem key={id} onSelect={(e) => choose(e, id)} className="flex items-center gap-2">
            <Dot on={scope.model === id} />
            <span className={`min-w-0 truncate font-mono text-xs ${scope.model === id ? "text-sol-text font-medium" : "text-sol-text-secondary"}`}>{id}</span>
            {name && <span className="ml-auto truncate text-meta text-sol-text-dim">{name}</span>}
          </DropdownMenuItem>
        );
      })}
    </>
  );
}
