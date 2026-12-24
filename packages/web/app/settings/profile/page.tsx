import { useCurrentUser } from "../../../hooks/useCurrentUser";
import { useFollowServerValue } from "../../../hooks/useFollowServerValue";
import { useCoarseNow } from "../../../hooks/useCoarseNow";
import { useState, type CSSProperties, type ReactNode } from "react";
import { useQuery, useMutation } from "convex/react";
import { useShallow } from "zustand/react/shallow";
import { toast } from "sonner";
import {
  Activity, Globe, LayoutList, MonitorDot, Palette, User, Volume2,
} from "lucide-react";
import { api } from "@codecast/convex/convex/_generated/api";
import { personalSettingOn } from "@codecast/shared/contracts";
import { anyWorkspaceFeature } from "../../../lib/teamFeatures";
import { SUPPORTED_LOCALES, type AppLocale } from "@codecast/shared/i18n";
import { useI18n, useT } from "../../../hooks/useI18n";
import { Input } from "../../../components/ui/input";
import { Button } from "../../../components/ui/button";
import { Textarea } from "../../../components/ui/textarea";
import { Switch } from "../../../components/ui/switch";
import { SelectBox } from "../../../components/ui/select-box";
import { profileChanges } from "../../../lib/profileForm";
import { useInboxStore, type MyProfilePatch, resolveSimpleView, resolveInboxCompact, resolveVisualStyle, type ClientUI } from "../../../store/inboxStore";
import { BUBBLE_HUE_VAR, BUBBLE_PRESETS, DEFAULT_BUBBLE_PRESET, isCustomBubbleColor, resolveBubbleHue } from "../../../lib/bubbleColor";
import { useTheme, type VisualStyle } from "../../../components/ThemeProvider";
import { ThemePicker } from "../../../components/theme/ThemePicker";
import { resolveCommentsEnabled, resolveImageThumbs, resolveShowBranchPill, resolveShowCharacters } from "../../../lib/uiPrefDefaults";
import { useDeviceMuted } from "../../../lib/deviceMute";
import {
  SettingsField, SettingsLinkRow, SettingsOptionGroup, SettingsPanel, SettingsRow, SettingsSection,
} from "../../../components/settings/ui";
import { RecapDefaultRow } from "../../../components/settings/RecapDefaultRow";
import { ClearOnPrRows } from "../../../components/settings/ClearOnPrRows";
import { HideEmailRow } from "../../../components/settings/HideEmailRow";
import { TelemetryOptOutSection } from "../../../components/settings/TelemetryOptOutSection";

export default function ProfilePage() {
  const { user } = useCurrentUser();
  if (!user) return null;
  return (
    <SettingsPanel>
      <ProfileSection key={user._id} user={user} />
      <AppearanceSection />
      <InterfaceSection />
      <TelemetryOptOutSection />
      <DaemonSection user={user} />
      <PublicProfileSection user={user} />
    </SettingsPanel>
  );
}

// ── profile ────────────────────────────────────────────────────────────────

/** The identity form. Fields hold the CURRENT values and save what changed —
 *  the old form showed placeholders, cleared itself on save, and echoed the
 *  real value only as hint text below each input. */
function ProfileSection({ user }: { user: any }) {
  const t = useT();
  const updateMyProfile = useInboxStore((s) => s.updateMyProfile);
  const [form, setForm] = useState({
    bio: user.bio ?? "", title: user.title ?? "",
    status: user.status ?? "available", timezone: user.timezone ?? "",
  });
  // What the form held when it loaded, and after each save: only what differs from it is saved. The row can change under
  // an open form (hiding an address renames a person, turning it off puts the name back), and a form that sent every field
  // would write the old name over the new one.
  const [loaded, setLoaded] = useState(form);

  // The server may rewrite the stored name (turning on "Hide my email" replaces a name that spells the address):
  // an untouched name field follows the row, an edited one keeps what was typed.
  const [name, setName] = useFollowServerValue(user.name ?? "");

  const set = (key: keyof typeof form) => (value: string) => setForm((f) => ({ ...f, [key]: value }));
  // The name is saved when it differs from the row as it is now, and every other field when it differs from what the
  // form held when it loaded or was last saved.
  const changed = profileChanges(form, loaded, name, user.name ?? "");
  const dirty = Object.keys(changed).length > 0;

  // Local-first: the store patches the user and roster rows now (a refusal
  // rolls back with the standard dispatch toast). A cleared field is sent as
  // an empty string: clearing is a real edit, and updateProfile skips only undefined.
  const handleSave = () => {
    updateMyProfile(changed as MyProfilePatch);
    setLoaded(form);
    toast.success(t("Profile saved"));
  };

  const identity = `${user.email}${user.github_username ? ` · @${user.github_username}` : ""}`;
  const inputClass = "bg-sol-bg border-sol-border text-sol-text";
  return (
    <SettingsSection title={t("Profile")} icon={User} description={t("How you appear to your team.")}>
      <div className="grid grid-cols-1 sm:grid-cols-2 sm:divide-x divide-sol-border/40">
        <SettingsField label={t("Display name")} htmlFor="name">
          <Input id="name" value={name} onChange={(e) => setName(e.target.value)} placeholder={t("Your name")} className={inputClass} />
        </SettingsField>
        <SettingsField label={t("Title / role")} htmlFor="title">
          <Input id="title" value={form.title} onChange={(e) => set("title")(e.target.value)} placeholder={t("e.g. Senior Developer")} className={inputClass} />
        </SettingsField>
      </div>
      <SettingsField label={t("Bio")} htmlFor="bio">
        <Textarea id="bio" rows={2} value={form.bio} onChange={(e) => set("bio")(e.target.value)} placeholder={t("A line about yourself")} className={inputClass} />
      </SettingsField>
      <div className="grid grid-cols-1 sm:grid-cols-2 sm:divide-x divide-sol-border/40">
        <SettingsField label={t("Status")} htmlFor="status">
          {/* Sized to sit beside the Input fields: same height, text size and surface. */}
          <SelectBox id="status" value={form.status} onChange={(e) => set("status")(e.target.value)} wrapperClassName="w-full" className="h-9 rounded-md bg-sol-bg text-sm">
            <option value="available">{t("Available")}</option>
            <option value="busy">{t("Busy")}</option>
            <option value="away">{t("Away")}</option>
          </SelectBox>
        </SettingsField>
        <SettingsField label={t("Timezone")} htmlFor="timezone">
          <Input id="timezone" value={form.timezone} onChange={(e) => set("timezone")(e.target.value)} placeholder={t("e.g. America/Los_Angeles")} className={inputClass} />
        </SettingsField>
      </div>
      <HideEmailRow />
      <SettingsRow
        label={<span className="text-xs text-sol-text-muted">{t("Signed in as {identity}", { identity })}</span>}
      >
        <Button
          size="sm"
          onClick={handleSave}
          disabled={!dirty}
          variant="cyan"
        >
          {t("Save changes")}
        </Button>
      </SettingsRow>
    </SettingsSection>
  );
}

// ── interface preferences ──────────────────────────────────────────────────

function AppearanceSection() {
  const { theme, toggleTheme, visualStyle, setVisualStyle } = useTheme();
  const { locale, setLocale, t } = useI18n();
  const options = ([
    { value: "modern", label: t("Modern"), description: <StyleOptionPreview variant="modern" caption={t("Sans type, grouped navigation, one page header")} /> },
    { value: "classic", label: t("Mono"), description: <StyleOptionPreview variant="classic" caption={t("Monospace, compact, information-dense")} /> },
    { value: "minimal", label: t("Minimal"), description: <StyleOptionPreview variant="minimal" caption={t("Neutral, spacious, reading-first")} /> },
  ] satisfies Array<{ value: VisualStyle; label: string; description: ReactNode }>);
  return (
    <SettingsSection title={t("Appearance")} icon={Palette} description={t("Choose the visual language for every Codecast surface.")}>
      <SettingsRow label={<label htmlFor="dark-mode">{t("Dark mode")}</label>} description={t("Applies to all your windows and popups, on every device.")}>
        <Switch id="dark-mode" checked={theme === "dark"} onCheckedChange={toggleTheme} aria-label={t("Dark mode")} />
      </SettingsRow>
      <SettingsRow
        label={<label htmlFor="interface-language">{t("Language")}</label>}
        description={t("Choose the language used across the Codecast interface.")}
      >
        <SelectBox
          id="interface-language"
          aria-label={t("Language")}
          value={locale}
          onChange={(e) => setLocale(e.target.value as AppLocale)}
          className="h-8 rounded-md bg-sol-bg text-xs"
        >
          {SUPPORTED_LOCALES.map((opt) => (
            <option key={opt.id} value={opt.id}>{opt.nativeLabel}</option>
          ))}
        </SelectBox>
      </SettingsRow>
      <RecapDefaultRow />
      <SettingsField label={t("Interface style")}>
        <SettingsOptionGroup
          value={visualStyle}
          onChange={(value) => setVisualStyle(value as VisualStyle)}
          label={t("Interface style")}
          options={options}
          className="visual-style-options w-full"
        />
      </SettingsField>
      {visualStyle === "modern" && <ModernFocusedField />}
      {visualStyle === "modern" && <ModernExperimentalField />}
      <ColorThemeField />
      {visualStyle === "minimal" && <BubbleColorField />}
    </SettingsSection>
  );
}

/** Modern's trimmed variant (inboxStore.isModernFocused), shown only under
 *  Modern. Off, Modern keeps every rail row, chip and button it has. */
function ModernFocusedField() {
  const t = useT();
  const on = useInboxStore((s) => s.clientState.ui?.modern_focused === true);
  const updateUI = useInboxStore((s) => s.updateClientUI);
  return (
    <SettingsRow
      label={<label htmlFor="modern-focused">{t("Focused")}</label>}
      description={t("A shorter rail, one Filter menu in place of the chips, spawned workers folded under the agent that started them, one banner at a time, and no session list beside the inbox board.")}
    >
      <Switch id="modern-focused" checked={on} onCheckedChange={(v) => updateUI({ modern_focused: v })} aria-label={t("Modern focused")} />
    </SettingsRow>
  );
}

/** Modern's Experimental switch (useIsModernExperimental), shown only
 *  under Modern: what is being tried before it becomes Modern's own. */
function ModernExperimentalField() {
  const t = useT();
  const on = useInboxStore((s) => s.clientState.ui?.modern_experimental === true);
  const updateUI = useInboxStore((s) => s.updateClientUI);
  return (
    <SettingsRow
      label={<label htmlFor="modern-experimental">{t("Experimental")}</label>}
      description={t("One-press starts for each workspace in the rail, and a start row in the new-session composer that switches workspace, saves a start as that workspace's default and follows the workspace your prompt names.")}
    >
      <Switch id="modern-experimental" checked={on} onCheckedChange={(v) => updateUI({ modern_experimental: v })} aria-label={t("Modern experimental")} />
    </SettingsRow>
  );
}

/** The color theme, over either style: codecast's own, then any a mod adds. */
function ColorThemeField() {
  const t = useT();
  return (
    <SettingsField label={t("Color theme")}>
      <ThemePicker />
    </SettingsField>
  );
}

/** The color of your own messages in Minimal: a row of swatches, the last one
 *  a native color well for anything else. The sample bubble beside the label is
 *  painted by the same stylesheet variable the conversation uses, so what you
 *  pick here is what you read there. */
function BubbleColorField() {
  const t = useT();
  const stored = useInboxStore((s) => s.clientState?.ui?.user_bubble_color);
  const updateUI = useInboxStore((s) => s.updateClientUI);
  const custom = isCustomBubbleColor(stored);
  const activePreset = custom ? null : (BUBBLE_PRESETS.find((p) => p.id === stored)?.id ?? DEFAULT_BUBBLE_PRESET);
  return (
    <SettingsField label={t("Your message color")} hint={t("The bubble behind the messages you send. It follows you to every device.")}>
      <div className="cc-bubble-scope flex flex-wrap items-center gap-x-5 gap-y-3">
        <div role="radiogroup" aria-label={t("Your message color")} className="flex items-center gap-2">
          {BUBBLE_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              role="radio"
              aria-checked={activePreset === p.id}
              aria-label={p.label}
              title={p.label}
              onClick={() => updateUI({ user_bubble_color: p.id })}
              className="cc-bubble-swatch"
              style={{ "--swatch": p.hue } as CSSProperties}
            />
          ))}
          <label className="cc-bubble-swatch cc-bubble-swatch--custom" data-checked={custom ? "" : undefined} title={t("Custom color")} style={custom ? ({ "--swatch": resolveBubbleHue(stored) } as CSSProperties) : undefined}>
            <span className="sr-only">{t("Custom color")}</span>
            {/* A color well fires `input` for every pixel of a drag and `change`
                once when it closes. The drag previews on this field alone
                (.cc-bubble-scope mixes its own fill), so a pick that is
                cancelled leaves the app untouched; only `change` is a
                preference write, and it clears the preview. */}
            <input
              type="color"
              defaultValue={resolveBubbleHue(stored)}
              key={resolveBubbleHue(stored)}
              onInput={(e) => e.currentTarget.closest<HTMLElement>(".cc-bubble-scope")?.style.setProperty(BUBBLE_HUE_VAR, e.currentTarget.value)}
              onBlur={(e) => e.currentTarget.closest<HTMLElement>(".cc-bubble-scope")?.style.removeProperty(BUBBLE_HUE_VAR)}
              ref={(el) => {
                if (!el) return;
                const commit = () => {
                  el.closest<HTMLElement>(".cc-bubble-scope")?.style.removeProperty(BUBBLE_HUE_VAR);
                  updateUI({ user_bubble_color: el.value });
                };
                el.addEventListener("change", commit);
                return () => el.removeEventListener("change", commit);
              }}
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
            />
          </label>
        </div>
        <span aria-hidden className="cc-bubble-sample">{t("Sounds good, ship it")}</span>
      </div>
    </SettingsField>
  );
}

function StyleOptionPreview({ variant, caption }: { variant: VisualStyle; caption: string }) {
  return (
    <span className="mt-2 block">
      <span aria-hidden="true" className={`cc-style-preview cc-style-preview--${variant}`}>
        <span className="cc-style-preview__nav"><i /><i /><i /></span>
        <span className="cc-style-preview__body"><i /><i /><i /></span>
        <span className="cc-style-preview__rail"><i /><i /></span>
      </span>
      <span className="mt-1.5 block">{caption}</span>
    </span>
  );
}

const INTERFACE_TOGGLES: Array<{
  prefKey: keyof ClientUI;
  label: string;
  desc: string;
  /** Keys that default ON read `!== false`; default-OFF keys read `=== true`. */
  defaultOn?: boolean;
  /** The preference is decided elsewhere right now: the row shows that value,
   *  cannot be switched, and says why. The stored value is kept for when that ends. */
  locked?: (ui: ClientUI | undefined) => { on: boolean; why: string } | undefined;
  /** Shown only when this holds (a switch over a team feature the person's teams have not turned on means nothing). */
  shown?: (teams: TeamsWithFeatures) => boolean;
  /** The value when it is not a plain stored boolean (a default that depends
   *  on the style). Overrides `defaultOn`. */
  resolve?: (ui: ClientUI | undefined, teams: TeamsWithFeatures) => boolean;
}> = [
  { prefKey: "simple_view", label: "Simple view", desc: "Calmer conversations and inbox cards — secondary badges, counts and meta rows drop away", defaultOn: true, locked: (ui) => (resolveVisualStyle(ui) === "minimal" && resolveSimpleView(ui) ? { on: true, why: "Always on in the Minimal style" } : undefined) },
  { prefKey: "inbox_compact", label: "Compact session list", desc: "One line per session in the inbox: the title, its state and when it last moved. Works in every style, and is how Minimal lists sessions unless you turn it off", resolve: resolveInboxCompact },
  { prefKey: "inbox_image_thumbs", label: "Image thumbnails", desc: "Show a small thumbnail on inbox session rows when a session contains images", resolve: resolveImageThumbs },
  { prefKey: "show_agent_icon", label: "Agent icon", desc: "Show each session's agent client (Claude Code, opencode, …) next to its title in the inbox", defaultOn: true },
  { prefKey: "show_characters", label: "Characters", desc: "Roles wear a portrait and a name. Off, each role shows an icon of what it looks after and its title, and no session wears a character", resolve: resolveShowCharacters },
  { prefKey: "personify_sessions", label: "Personify every session", desc: "Give every session a portrait and a name, not just the ones you name yourself. Roles always have one", defaultOn: false, locked: (ui) => (!resolveShowCharacters(ui) ? { on: false, why: "Off while Characters is off" } : undefined) },
  { prefKey: "show_model_badge", label: "Model badge", desc: "Show each session's model in the inbox session list" },
  { prefKey: "show_device_icon", label: "Machine icon", desc: "Mark inbox sessions that run somewhere else: a cloud icon for a cloud machine, a small device icon for another of your machines", defaultOn: true },
  { prefKey: "show_branch_pill", label: "Branch pill", desc: "Show a pill on inbox cards when a session sits off the default branch: its branch, or the short commit when its checkout is detached", resolve: resolveShowBranchPill },
  { prefKey: "comments_enabled", label: "Comments", desc: "Show the tools to leave comments on conversations. You can always read and reply to comments others leave, even with this off.", resolve: resolveCommentsEnabled },
  { prefKey: "auto_open_browser_panes", label: "Open agent pane offers", desc: "When an agent offers a page (cast browser pane), open it beside the conversation you are reading instead of waiting for a click" },
  { prefKey: "composer_suggestions", label: "Suggested replies", desc: "One-tap reply suggestions above the composer when a session waits on you, predicted from the session and how you usually reply", resolve: resolveComposerSuggestions },
  { prefKey: "work_queue", label: "Work queue", desc: "New sessions wait for a machine with memory to spare. Off, they start at once", defaultOn: true, shown: (teams) => anyWorkspaceFeature(teams, "work_queue") },
];

type TeamsWithFeatures = Parameters<typeof personalSettingOn>[1];

/** Suggested replies: your own choice, else the workspace's team default. */
function resolveComposerSuggestions(ui: ClientUI | undefined, teams: TeamsWithFeatures): boolean {
  return personalSettingOn(ui?.composer_suggestions, teams, ui?.active_team_id, "composer_suggestions");
}

function InterfaceSection() {
  const t = useT();
  return (
    <SettingsSection title={t("Interface")} icon={LayoutList} description={t("What the inbox and conversations show.")}>
      {INTERFACE_TOGGLES.map((item) => (
        item.shown ? <ShownPrefToggleRow key={item.prefKey} {...item} /> : <PrefToggleRow key={item.prefKey} {...item} />
      ))}
      <ClearOnPrRows />
      <SoundsLinkRow />
    </SettingsSection>
  );
}

function ShownPrefToggleRow(item: (typeof INTERFACE_TOGGLES)[number]) {
  const shown = useInboxStore((s) => item.shown!(s.teams || []));
  return shown ? <PrefToggleRow {...item} /> : null;
}

function PrefToggleRow(item: (typeof INTERFACE_TOGGLES)[number]) {
  const t = useT();
  const enabled = useInboxStore((s) => {
    if (item.resolve) return item.resolve(s.clientState?.ui, s.teams || []);
    const v = s.clientState?.ui?.[item.prefKey];
    return item.defaultOn ? v !== false : v === true;
  });
  const locked = useInboxStore(useShallow((s) => item.locked?.(s.clientState?.ui)));
  const updateUI = useInboxStore((s) => s.updateClientUI);
  const label = t(item.label);
  const desc = t(item.desc);
  return (
    <SettingsRow label={label} description={locked ? `${desc} (${t(locked.why)})` : desc} disabled={!!locked}>
      <Switch checked={locked ? locked.on : enabled} disabled={!!locked} onCheckedChange={(v) => updateUI({ [item.prefKey]: v } as Partial<ClientUI>)} aria-label={label} />
    </SettingsRow>
  );
}

function SoundsLinkRow() {
  const t = useT();
  const soundsOn = useInboxStore((s) => s.clientState?.ui?.sounds_enabled !== false);
  const deviceMuted = useDeviceMuted();
  return (
    <SettingsLinkRow
      icon={Volume2}
      label={t("Sounds")}
      description={t("Volume and per-event sound controls")}
      value={deviceMuted ? t("Muted here") : soundsOn ? t("On") : t("Off")}
      onClick={() => useInboxStore.getState().openSettingsModal("sounds")}
    />
  );
}

// ── daemon ─────────────────────────────────────────────────────────────────

function relativeTime(timestamp: number | undefined, now: number, t: ReturnType<typeof useT>): string {
  if (!timestamp) return t("Never");
  const diff = now - timestamp;
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);
  if (minutes < 1) return t("Just now");
  if (minutes < 60) return t("{count, plural, one {# minute ago} other {# minutes ago}}", { count: minutes });
  if (hours < 24) return t("{count, plural, one {# hour ago} other {# hours ago}}", { count: hours });
  return t("{count, plural, one {# day ago} other {# days ago}}", { count: days });
}

function DaemonSection({ user }: { user: any }) {
  const { t, locale } = useI18n();
  // A clock the section ticks on, so "Connected" turns to "Not connected"
  // when the daemon stops, not only when something else redraws the panel.
  const now = useCoarseNow(15_000);
  const connected = user.daemon_last_seen && now - user.daemon_last_seen < 60000;
  return (
    <SettingsSection title={t("Daemon")} icon={Activity} description={t("The background process that connects your machines.")}>
      <SettingsRow label={t("Status")}>
        <span className={`inline-flex items-center gap-1.5 text-sm font-medium ${connected ? "text-sol-green" : "text-sol-orange"}`}>
          <MonitorDot className="h-3.5 w-3.5" />
          {connected ? t("Connected") : t("Not connected")}
        </span>
      </SettingsRow>
      <SettingsRow label={t("Last seen")}>
        {user.daemon_last_seen ? `${relativeTime(user.daemon_last_seen, now, t)} · ${new Date(user.daemon_last_seen).toLocaleString(locale === "zh-CN" ? "zh-CN" : undefined)}` : t("Never")}
      </SettingsRow>
    </SettingsSection>
  );
}

// ── public profile ─────────────────────────────────────────────────────────

// Claim a handle + flip the master public-profile switch. The handle is the
// public URL, so enabling is gated on having claimed one (the mutation enforces
// this too). Availability is checked live as you type via isUsernameAvailable.
function PublicProfileSection({ user }: { user: any }) {
  const t = useT();
  const claimUsername = useMutation(api.users.claimUsername);
  const setEnabled = useMutation(api.users.setPublicProfileEnabled);

  const [handle, setHandle] = useState<string>(user.username || "");
  const [claiming, setClaiming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trimmed = handle.trim().toLowerCase();
  const dirty = trimmed !== (user.username || "");
  // Only probe availability for a changed, non-trivial candidate.
  const check = useQuery(
    api.users.isUsernameAvailable,
    dirty && trimmed.length >= 3 ? { username: trimmed } : "skip"
  );
  const suggestion = user.github_username && !user.username ? user.github_username.toLowerCase() : null;

  const handleClaim = async () => {
    setClaiming(true);
    setError(null);
    try {
      await claimUsername({ username: trimmed });
    } catch (e: any) {
      setError(e?.message?.replace(/^.*Error:\s*/, "") || t("Could not claim username"));
    } finally {
      setClaiming(false);
    }
  };

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const canEnable = !!user.username;
  const profileUrl = `${origin}/${user.username || t("your-handle")}`;

  return (
    <SettingsSection
      title={t("Public profile")}
      icon={Globe}
      description={
        <>
          {t("When on, anyone can view")}{" "}
          <span className="font-mono text-sol-text-muted">{profileUrl}</span>{" "}
          {t("— your identity, an anonymized activity graph, and the sessions you've pinned. Off by default; nothing is public until you turn this on.")}
        </>
      }
      actions={
        <Switch
          checked={!!user.public_profile_enabled}
          disabled={!canEnable}
          onCheckedChange={(v) => setEnabled({ enabled: v }).catch(() => {})}
          aria-label={t("Public profile")}
        />
      }
    >
      <SettingsField
        label={t("Username")}
        htmlFor="handle"
        hint={
          error ? (
            <span className="text-sol-red">{error}</span>
          ) : suggestion && !user.username && !dirty ? (
            <button onClick={() => setHandle(suggestion)} className="text-sol-cyan hover:underline">
              {t("Use @{suggestion} from GitHub", { suggestion })}
            </button>
          ) : dirty && trimmed.length >= 3 && check ? (
            check.available ? (
              <span className="text-sol-green">{t("@{username} is available", { username: trimmed })}</span>
            ) : (
              <span className="text-sol-orange">{check.reason}</span>
            )
          ) : user.username ? (
            <span>
              {t("Your profile lives at")}{" "}
              <a href={`/${user.username}`} target="_blank" rel="noreferrer" className="text-sol-cyan hover:underline">
                /{user.username}
              </a>
            </span>
          ) : (
            t("Claim a username to enable your public profile.")
          )
        }
      >
        <div className="flex items-center gap-2">
          <div className="flex flex-1 items-center rounded-md border border-sol-border bg-sol-bg px-2 focus-within:border-sol-cyan/50">
            <span className="select-none text-sm text-sol-text-dim">/</span>
            <Input
              id="handle"
              value={handle}
              onChange={(e) => setHandle(e.target.value)}
              placeholder={suggestion || t("your-handle")}
              className="border-0 bg-transparent px-1 focus-visible:ring-0"
              autoCapitalize="none"
              spellCheck={false}
            />
          </div>
          <Button
            size="sm"
            onClick={handleClaim}
            disabled={!dirty || claiming || trimmed.length < 3 || (check && !check.available)}
            variant="cyan"
          >
            {claiming ? t("Saving…") : user.username ? t("Update") : t("Claim")}
          </Button>
        </div>
      </SettingsField>
    </SettingsSection>
  );
}
