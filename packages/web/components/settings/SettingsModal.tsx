import { useCallback, useMemo, useRef, useState } from "react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import {
  Terminal, Bot, RefreshCw, User, KeyRound, Users, Plug, Monitor, Bell, Laptop, UserCog, Blocks, X,
  Search, Volume2, Keyboard, Code2, Video, AudioLines, ArrowRightLeft, MonitorSmartphone, AppWindow, Unplug, Cable, Cpu, ArrowUpRight, CircleGauge, ShieldCheck, Layers, ScrollText, BadgeCheck, ChevronLeft, Smartphone } from "lucide-react";
import { useRouter } from "next/navigation";
import type { LucideIcon } from "lucide-react";
import { useInboxStore, useTrackedStore } from "../../store/inboxStore";
import { useT } from "../../hooks/useI18n";
import { useEventListener } from "../../hooks/useEventListener";
import { useIsDesktop } from "../../lib/desktop";
import { ErrorBoundary } from "../ErrorBoundary";
import type { SettingsSectionId } from "../../lib/settingsSections";
import { useDesktopSettings } from "../../hooks/useDesktopSettings";

import ProfilePanel from "../../app/settings/profile/page";
import AccountsPanel from "../../app/settings/accounts/page";
import NotificationsPanel from "../../app/settings/notifications/page";
import SoundsPanel from "../../app/settings/sounds/page";
import KeyboardPanel from "../../app/settings/keyboard/page";
import EditorPanel from "../../app/settings/editor/page";
import CallsPanel from "../../app/settings/calls/page";
import VoicePanel from "../../app/settings/voice/page";
import TeamPanel from "../../app/settings/team/page";
import ManagedDevicesPanel from "../../app/settings/managed-devices/page";
import AccessLogPage from "../../app/settings/access-log/page";
import VaultGroupsPage from "../../app/settings/vault-groups/page";
import { useActiveTeamLogsAccess } from "../../hooks/useActiveTeamLogsAccess";
import SyncPanel from "../../app/settings/sync/page";
import IntegrationsPanel from "../../app/settings/integrations/page";
import PhonePanel from "../../app/settings/phone/page";
import AgentsPanel from "../../app/settings/agents/page";
import AgentLibraryPanel from "../../app/settings/agent-library/page";
import HarnessPanel from "../../app/settings/harness/page";
import ApprovalsPanel from "../../app/settings/approvals/page";
import DaemonPanel from "../../app/settings/daemon/page";
import ProviderKeysPanel from "../../app/settings/provider-keys/page";
import ClaudeAccountsPanel from "../../app/settings/claude-accounts/page";
import AccountPoolPanel from "../../app/settings/account-pool/page";
import CliPanel from "../../app/settings/cli/page";
import DevicesPanel from "../../app/settings/devices/page";
import MigratePanel from "../../app/settings/migrate/page";
import DesktopPanel from "../../app/settings/desktop/page";
import AppsPanel from "../../app/settings/apps/page";
import InstalledAppsPanel from "../../app/settings/installed-apps/page";
import McpServersPanel from "../../app/settings/mcp-servers/page";
import ConnectedAgentsPanel from "../../app/settings/connected-agents/page";
import PlanPanel from "../../app/settings/plan/page";
import { modernButton, modernDialog, modernField, modernLook, modernMenuLabel, modernScrim } from "../ui/modernLook";

const PANELS: Record<PanelId, React.ComponentType> = {
  "general": ProfilePanel,
  "accounts": AccountsPanel,
  "plan": PlanPanel,
  "notifications": NotificationsPanel,
  "sounds": SoundsPanel,
  "keyboard": KeyboardPanel,
  "editor": EditorPanel,
  "calls": CallsPanel,
  "voice": VoicePanel,
  "team": TeamPanel,
  "managed-devices": ManagedDevicesPanel,
  "access-log": AccessLogPage,
  "vault-groups": VaultGroupsPage,
  "sync": SyncPanel,
  "integrations": IntegrationsPanel,
  "phone": PhonePanel,
  "agents": AgentsPanel,
  "agent-library": AgentLibraryPanel,
  "harness": HarnessPanel,
  "approvals": ApprovalsPanel,
  "daemon": DaemonPanel,
  "provider-keys": ProviderKeysPanel,
  "claude-accounts": ClaudeAccountsPanel,
  "account-pool": AccountPoolPanel,
  "cli": CliPanel,
  "devices": DevicesPanel,
  "migrate": MigratePanel,
  "desktop": DesktopPanel,
  "apps": AppsPanel,
  "installed-apps": InstalledAppsPanel,
  "mcp-servers": McpServersPanel,
  "connected-agents": ConnectedAgentsPanel,
};

/** Privacy lives inside Sync & Privacy, so a link to it opens that panel. */
type PanelId = Exclude<SettingsSectionId, "privacy">;

interface SectionDef {
  id: PanelId;
  label: string;
  icon: LucideIcon;
  /** One line under the header title — what lives in this section. */
  desc: string;
  /** Extra words the nav search matches beyond the label. */
  keywords: string;
  desktopOnly?: boolean;
  /** Shown only to an admin of the active team. */
  adminOnly?: boolean;
  /** Shown only to an admin of the active team when its regulated mode is on. */
  regulatedOnly?: boolean;
}

/** A nav entry for a surface that outgrew settings: it leaves for its page. */
type LinkDef = Omit<SectionDef, "id"> & { id?: undefined; href: string };
type NavDef = SectionDef | LinkDef;

const GROUPS: { label: string; sections: NavDef[] }[] = [
  {
    label: "Account",
    sections: [
      { id: "general", label: "General", icon: User, desc: "Your profile and how the app looks and behaves", keywords: "profile preferences appearance theme language locale chinese bio timezone username public simple view badges 语言 中文" },
      { id: "plan", label: "Plan", icon: CircleGauge, desc: "Your assistant's plan, this month's use and extra credit", keywords: "billing usage allowance meter credit top up topup subscription stripe card payment invoice receipts upgrade wallet" },
      { id: "notifications", label: "Notifications", icon: Bell, desc: "What reaches you, and on which device", keywords: "push email digest mentions mute presence away" },
      { id: "sounds", label: "Sounds", icon: Volume2, desc: "What Codecast says out loud, and how loudly", keywords: "audio volume mute chime cue walkie chat ring quiet" },
      { id: "keyboard", label: "Keyboard", icon: Keyboard, desc: "Every shortcut, and the keys you'd rather press", keywords: "shortcuts keys hotkeys keybindings rebind chords customize" },
      { id: "editor", label: "Editor", icon: Code2, desc: "Vim and your vimrc, how code looks and saves, language servers", keywords: "code editor vim vimrc neovim font size line height relative numbers wrap whitespace autosave format on save tab size lsp language servers overlay" },
      { id: "calls", label: "Calls", icon: Video, desc: "How a call starts for you: camera, mic, devices, walkie, meetings", keywords: "camera microphone mic mute devices walkie huddle meeting record join always on recording light hands free press" },
      { id: "voice", label: "Voice", icon: AudioLines, desc: "Dictation into any box, hearing replies read aloud, and recognizing your voice in recordings", keywords: "read aloud reading aloud speak speaks spoken text to speech text-to-speech tts listen replies dictation dictate speech to text speech-to-text mic microphone transcribe talk language voice recognition recognize voiceprint samples speaker who said biometric voice note recording delete" },
      { id: "accounts", label: "Accounts", icon: KeyRound, desc: "Sign-in identities linked to this account", keywords: "github oauth email login delete danger" },
      { id: "apps", label: "Apps", icon: MonitorSmartphone, desc: "Codecast on your Mac, your iPhone and in Chrome", keywords: "desktop mac macos download dmg ios iphone ipad app store mobile phone push chrome extension install" },
      { id: "installed-apps", label: "Installed apps", icon: AppWindow, desc: "Pages installed as apps on this computer, and what each may do", keywords: "install page app desktop dock taskbar permissions grants notifications menu bar tray shortcuts full access uninstall review" },
      { id: "connected-agents", label: "Connected agents", icon: Cable, desc: "Claude, Cursor, Codex and other agents that read codecast as you", keywords: "mcp claude cursor codex chatgpt connector oauth outside agent connect disconnect revoke address" },
    ],
  },
  {
    label: "Workspace",
    sections: [
      { id: "team", label: "Team", icon: Users, desc: "Members, identity and the features your team runs", keywords: "members invite roles icon org statuses delete team remove team" },
      { id: "vault-groups", label: "Vault access", icon: Users, desc: "Who the team's Vault opens to: admins only, or named groups", keywords: "vault secrets admins only lock groups access permissions roles restricted rbac who can use payments" },
      { id: "managed-devices", label: "Managed devices", icon: ShieldCheck, desc: "Deploy codecast to your team's Macs with an MDM, and the policy they carry", adminOnly: true, keywords: "mdm jamf kandji intune mosyle enrollment profile pkg installer policy restrictions fleet it admin" },
      { id: "access-log", label: "Access log", icon: ScrollText, desc: "Every open, export, download and staff read of your team's regulated data", regulatedOnly: true, keywords: "audit hipaa access log compliance views exports downloads staff reads" },
      { id: "account-pool", label: "Account pool", icon: Layers, desc: "How much room your accounts have left, and who spends them", keywords: "shared pool team claude codex accounts usage tokens who spent runway room left run out add account limit graph" },
      { id: "sync", label: "Sync & Privacy", icon: RefreshCw, desc: "Which projects sync, and who can see them", keywords: "projects sharing visibility private workspace directories" },
      { id: "integrations", label: "Integrations", icon: Plug, desc: "The Chrome extension, Slack, GitHub, Linear, Google, Notion, and the product sources Ops reads", keywords: "whisk mail email calendar assistant chrome browser extension web store pair slack github linear google gmail notion connect oauth install repositories issues sync apps sentry posthog sdk ingest key product sources ops" },
      { id: "mcp-servers", label: "Shared MCP servers", icon: Plug, desc: "Remote MCP servers your team shares, and which of their tools are on", keywords: "mcp model context protocol server tool azure key gateway shared enable disable" },
      { id: "phone", label: "Text messages", icon: Smartphone, desc: "Text your agents and get alerts", keywords: "phone text sms imessage number pair pairing linq stop decisions blocked deploy texts mobile teammates agents reply" },
    ],
  },
  {
    label: "Machines",
    sections: [
      { href: "/agent-features", label: "Agent Features", icon: Blocks, desc: "What codecast teaches your agents, per device", keywords: "snippets skills capabilities device memory messaging tasks triggers browser" },
      { id: "harness", label: "Harness", icon: Unplug, desc: "Codecast's hooks, and every change it made to your agent setup", keywords: "hooks claude.md agents.md settings.json statusline changes history harness automatic" },
      { id: "provider-keys", label: "Provider Keys", icon: KeyRound, desc: "Model provider credentials per device", keywords: "api key anthropic openai secret" },
      { id: "cli", label: "CLI", icon: Terminal, desc: "Install the cast CLI, sign a machine in and pair Chrome", keywords: "install token terminal shell chrome browser extension web store pair" },
      { id: "agents", label: "Agents", icon: Bot, desc: "Permission modes and default parameters", keywords: "permissions yolo model parameters defaults" },
      { id: "approvals", label: "Approvals", icon: BadgeCheck, desc: "Commands and edits your agents run without asking, per project", keywords: "permissions always allow saved approvals rules deny never git push" },
      { id: "agent-library", label: "Agent Library", icon: Bot, desc: "Named agent definitions and chains: client, model, effort, tools, prompt", keywords: "definitions roles reviewer scout chain pipeline subagent model effort prompt as" },
      { id: "claude-accounts", label: "Claude Accounts", icon: UserCog, desc: "Saved Claude sign-ins, and whether codecast continues stopped sessions", keywords: "usage limits switch profiles anthropic recovery auto continue resume retry revive crash" },
      { id: "devices", label: "Devices", icon: Laptop, desc: "Every machine running the daemon", keywords: "machines daemon ssh checkouts online share team shared" },
      { id: "daemon", label: "Daemon", icon: Cpu, desc: "Version, health and updates of each machine's daemon", keywords: "version update automatic auto update status running health restart upgrade" },
      { id: "migrate", label: "Migration", icon: ArrowRightLeft, desc: "Move many sessions to a cloud host or back, in one go", keywords: "migrate move bulk cloud host laptop transfer sessions batch" },
      { id: "desktop", label: "Desktop", icon: Monitor, desc: "The desktop app: shortcuts and meeting detection", keywords: "shortcuts hotkeys meetings version updates", desktopOnly: true },
    ],
  },
];

const ALL_SECTIONS = GROUPS.flatMap((g) => g.sections).filter((d): d is SectionDef => !!d.id);

export function SettingsModal() {
  useDesktopSettings();
  const t = useT();
  const s = useTrackedStore([(s) => s.settingsModalSection]);
  const isDesktop = useIsDesktop();
  const isTeamAdmin = useInboxStore((s) => {
    const active = s.clientState.ui?.active_team_id;
    return !!active && s.teams.some((t) => t?._id === active && t.role === "admin");
  });
  const logsAccess = useActiveTeamLogsAccess();
  const router = useRouter();
  const backdropRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  // A phone has no room for the list beside the panel: it shows one or the
  // other, the panel first (a link opens the section it names), and the
  // header's back button opens the list (labels, groups, search).
  const [phoneNav, setPhoneNav] = useState(false);

  const section = s.settingsModalSection;
  const close = useCallback(() => useInboxStore.getState().closeSettingsModal(), []);

  // Take focus on open and give it back on close. Without this, opening the
  // modal from the keyboard leaves focus in the background composer and every
  // typed character lands there, behind the dialog. Keyed on open-ness, not
  // section, so switching sections inside the modal doesn't re-steal focus.
  const open = !!section;
  const panelRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  useWatchEffect(() => {
    if (!open) return;
    restoreFocusRef.current = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    return () => {
      setQuery("");
      setPhoneNav(false);
      const prev = restoreFocusRef.current;
      if (prev && document.contains(prev)) prev.focus();
    };
  }, [open]);

  useEventListener(
    "keydown",
    useCallback((e: KeyboardEvent) => {
      if (section && e.key === "Escape") {
        // A nested dialog (a confirm dialog, the invite modal) owns this
        // Escape: Radix closes it in its capture-phase listener and the same
        // native event still bubbles here. Our own backdrop is one dialog, so
        // more than one means something is stacked on top.
        if (document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length > 1) return;
        e.stopPropagation();
        close();
      }
    }, [section, close]),
    document,
  );

  // Keep Tab inside the dialog. The panel is not portaled, so without this a
  // keyboard user walks off the last control into the app behind the backdrop.
  const trapFocus = useCallback((e: React.KeyboardEvent) => {
    if (e.key !== "Tab") return;
    const panel = panelRef.current;
    if (!panel) return;
    const focusables = Array.from(
      panel.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((el) => el.offsetParent !== null);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    // Nested portaled dialogs run their own focus scope; only wrap when focus
    // is actually on our edges.
    if (e.shiftKey) {
      if (active === first || active === panel) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last) {
      e.preventDefault();
      first.focus();
    }
  }, []);

  // The nav filter. Matching is deliberately loose — label, description,
  // keywords, group name — because "where does X live" is the question this
  // answers for a 14-section surface.
  const q = query.trim().toLowerCase();
  const visibleGroups = useMemo(() => {
    return GROUPS.map((group) => {
      const groupLabel = t(group.label);
      return {
        key: group.label,
        label: groupLabel,
        sections: group.sections.filter((d) => {
          if (d.desktopOnly && !isDesktop) return false;
          if (d.adminOnly && !isTeamAdmin) return false;
          if (d.regulatedOnly && !logsAccess) return false;
          if (!q) return true;
          return `${d.label} ${t(d.label)} ${d.desc} ${t(d.desc)} ${d.keywords} ${group.label} ${groupLabel}`.toLowerCase().includes(q);
        }),
      };
    }).filter((g) => g.sections.length > 0);
  }, [q, isDesktop, isTeamAdmin, logsAccess, t]);
  const firstMatch = visibleGroups[0]?.sections[0];
  const go = (d: NavDef) => {
    setPhoneNav(false);
    if (d.id) return useInboxStore.getState().openSettingsModal(d.id);
    close();
    router.push(d.href);
  };

  if (!section) return null;

  const shown = section === "privacy" ? "sync" : section;
  const active = ALL_SECTIONS.find((d) => d.id === shown) ?? ALL_SECTIONS[0];
  const Panel = PANELS[active.id];

  return (
    <div
      ref={backdropRef}
      className={`fixed inset-0 z-[150] flex items-center justify-center p-3 sm:p-6 bg-black/40 backdrop-blur-[2px] ${modernScrim}`}
      onMouseDown={(e) => { if (e.target === backdropRef.current) close(); }}
      role="dialog"
      aria-modal="true"
      aria-label={t("Settings")}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        onKeyDown={trapFocus}
        className={`w-full max-w-[1080px] h-[min(880px,94dvh)] bg-sol-bg border border-sol-border rounded-xl shadow-2xl flex overflow-hidden animate-fadeSlideIn outline-none ${modernDialog({ scroll: false })}`}
      >
        <nav className={`${phoneNav ? "flex w-full" : "hidden"} sm:flex sm:w-56 shrink-0 border-r border-sol-border bg-sol-bg-alt/40 flex-col modern:bg-sol-bg-alt`}>
          <div className="px-3 pt-3.5 pb-2">
            <div className="flex items-center justify-between gap-2 px-1.5 pb-2.5">
              <span className="text-sm font-semibold text-sol-text">{t("Settings")}</span>
              <button
                onClick={close}
                className={`sm:hidden shrink-0 p-1.5 -my-1.5 rounded-md text-sol-text-dim hover:text-sol-text hover:bg-sol-bg-highlight/50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sol-cyan/40 ${modernButton({ variant: "ghost", size: "icon-sm" })}`}
                aria-label={t("Close settings")}
              >
                <X className="w-[18px] h-[18px]" />
              </button>
            </div>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-sol-text-dim" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  // Esc clears a live filter before it closes the modal; Enter
                  // jumps to the first hit so search is a keyboard path, not
                  // just a filter.
                  if (e.key === "Escape" && query) {
                    e.stopPropagation();
                    setQuery("");
                  } else if (e.key === "Enter" && firstMatch) {
                    go(firstMatch);
                    setQuery("");
                  }
                }}
                placeholder={t("Search settings")}
                aria-label={t("Search settings sections")}
                className={`w-full rounded-md border border-sol-border/70 bg-sol-bg py-1.5 pl-7 pr-2 text-xs text-sol-text placeholder:text-sol-text-dim focus:border-sol-cyan/50 focus:outline-none ${modernLook(modernField, "modern:h-control-sm modern:py-0 modern:text-ui")}`}
              />
            </div>
          </div>
          <div className="scrollbar-auto flex-1 overflow-y-auto px-2 pt-0.5 pb-3">
            {visibleGroups.map((group) => (
              <div key={group.key} className="mb-1">
                <div className={`px-3 pt-2.5 pb-1 text-mark font-medium uppercase tracking-wider text-sol-text-dim ${modernLook(modernMenuLabel, "modern:px-3")}`}>
                  {group.label}
                </div>
                {group.sections.map((d) => {
                  const Icon = d.icon;
                  const isActive = d.id === active.id;
                  const label = t(d.label);
                  return (
                    <button
                      key={d.id ?? d.href}
                      onClick={() => go(d)}
                      title={label}
                      aria-label={label}
                      className={`w-full flex items-center justify-start gap-2.5 px-3 py-1.5 rounded-md text-sm transition-colors text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sol-cyan/40 ${
                        isActive
                          ? "bg-sol-cyan/15 text-sol-cyan font-medium"
                          : "text-sol-text-secondary hover:text-sol-text hover:bg-sol-bg-highlight/50"
                      } modern:min-h-control-sm modern:rounded-control modern:py-1 modern:text-ui modern:focus-visible:ring-0 modern:focus-visible:outline modern:focus-visible:outline-2 modern:focus-visible:outline-offset-1 modern:focus-visible:outline-[color:var(--focus-ring)] ${isActive ? "modern:bg-sol-cyan/10" : "modern:hover:bg-sol-text/[0.06]"}`}
                    >
                      <Icon className={`w-4 h-4 flex-shrink-0 ${isActive ? "" : "text-sol-text-dim"}`} />
                      <span className="truncate">{label}</span>
                      {!d.id && <ArrowUpRight className="ml-auto h-3.5 w-3.5 shrink-0 text-sol-text-dim" />}
                    </button>
                  );
                })}
              </div>
            ))}
            {q && visibleGroups.length === 0 && (
              <p className="px-3 pt-3 text-xs text-sol-text-dim">
                {t("Nothing matches “{query}”", { query })}
              </p>
            )}
          </div>
        </nav>

        <div className={`${phoneNav ? "hidden" : "flex"} sm:flex flex-1 min-w-0 flex-col`}>
          <header className="flex items-center justify-between gap-4 pl-2 sm:pl-6 pr-3 py-3 border-b border-sol-border">
            <button
              onClick={() => setPhoneNav(true)}
              className={`sm:hidden shrink-0 -mr-2 p-1.5 rounded-md text-sol-text-dim hover:text-sol-text hover:bg-sol-bg-highlight/50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sol-cyan/40 ${modernButton({ variant: "ghost", size: "icon-sm" })}`}
              aria-label={t("All settings")}
              title={t("All settings")}
            >
              <ChevronLeft className="w-[18px] h-[18px]" />
            </button>
            <div className="min-w-0 flex-1">
              <h2 data-cc-sheet-title className="text-base font-semibold text-sol-text leading-tight modern:text-title">{t(active.label)}</h2>
              <p className="truncate text-xs text-sol-text-muted">
                {t(active.desc)}
              </p>
            </div>
            <button
              onClick={close}
              className={`shrink-0 p-1.5 rounded-md text-sol-text-dim hover:text-sol-text hover:bg-sol-bg-highlight/50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sol-cyan/40 ${modernButton({ variant: "ghost", size: "icon-sm" })}`}
              aria-label={t("Close settings")}
            >
              <X className="w-[18px] h-[18px]" />
            </button>
          </header>
          <div key={active.id} className="scrollbar-auto flex-1 overflow-y-auto px-4 sm:px-6 py-5">
            <ErrorBoundary name="SettingsPanel" level="panel">
              <Panel />
            </ErrorBoundary>
          </div>
        </div>
      </div>
    </div>
  );
}


