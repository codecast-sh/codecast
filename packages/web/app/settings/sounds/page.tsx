import { useState } from "react";
import {
  MessageSquare, MonitorSpeaker, MousePointerClick, Phone, Play, Radio, Terminal, Volume2, VolumeX,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useInboxStore, type ClientUI } from "../../../store/inboxStore";
import { Switch } from "../../../components/ui/switch";
import { Slider } from "../../../components/ui/slider";
import { Button } from "../../../components/ui/button";
import { SettingsPanel, SettingsRow, SettingsSection } from "../../../components/settings/ui";
import {
  previewSoundCategory, SOUND_CATEGORIES,
  type SoundCategory,
} from "../../../lib/sounds";
import { canMuteDevice, setDeviceMuted, useDeviceMuted } from "../../../lib/deviceMute";
import { useWalkieDoor } from "../../../hooks/useWalkie";
import { WalkieCuesBlock } from "../../../components/settings/WalkieCuesBlock";
// Re-exported so the existing import path keeps working.
export { WalkieCuesBlock };

const CATEGORY_ICONS: Record<SoundCategory, LucideIcon> = {
  sessions: Terminal,
  chat: MessageSquare,
  calls: Phone,
  walkie: Radio,
  ui: MousePointerClick,
};

/** Every switch here gates a cue in lib/sounds.ts; every row can be
 *  auditioned. Previews play even for a switched-off category — hearing a cue
 *  is the only honest basis for deciding whether to enable it.
 *
 *  Two scopes on one page: "This device" (desktop app only) is this machine's
 *  alone, and everything under it syncs. While the device is muted the synced
 *  rows stay editable, for the other devices, but are dimmed and cannot
 *  preview, since nothing here can be heard. */
export default function SoundsSettingsPage() {
  const enabled = useInboxStore((s) => s.clientState?.ui?.sounds_enabled !== false);
  const updateUI = useInboxStore((s) => s.updateClientUI);
  const deviceMuted = useDeviceMuted();

  return (
    <SettingsPanel>
      {canMuteDevice() && (
        <SettingsSection title="This device" icon={MonitorSpeaker}>
          <SettingsRow
            label="Mute this device"
            description="This computer only: no cues, voices or notification chimes. Your other devices keep their sound."
          >
            <Switch checked={deviceMuted} onCheckedChange={setDeviceMuted} aria-label="Mute this device" />
          </SettingsRow>
        </SettingsSection>
      )}

      <SettingsSection
        title="Sound"
        icon={enabled && !deviceMuted ? Volume2 : VolumeX}
        description={deviceMuted
          ? "Synced across your devices. Muted on this one."
          : "Synced across your devices. Agent-controlled tabs stay quiet."}
        actions={<Switch checked={enabled} onCheckedChange={(v) => updateUI({ sounds_enabled: v })} aria-label="Sound effects" />}
      >
        <VolumeRow disabled={!enabled} deviceMuted={deviceMuted} />
      </SettingsSection>

      <SettingsSection
        title="What makes a sound"
        description="Choose which moments make a sound. The play button previews each one."
      >
        {SOUND_CATEGORIES.map((c) => (
          <CategoryRow key={c.id} id={c.id} prefKey={c.key} label={c.label} desc={c.desc} masterOn={enabled} deviceMuted={deviceMuted} />
        ))}
      </SettingsSection>

      <WalkieSection deviceMuted={deviceMuted} />
    </SettingsPanel>
  );
}

function VolumeRow({ disabled, deviceMuted }: { disabled: boolean; deviceMuted: boolean }) {
  const stored = useInboxStore((s) => {
    const v = s.clientState?.ui?.sound_volume;
    return typeof v === "number" ? v : 1;
  });
  const updateUI = useInboxStore((s) => s.updateClientUI);
  // Local while dragging so the store (and its persistence) sees one write per
  // gesture; the commit also auditions the new level, which is what makes the
  // slider settable by ear rather than by number.
  const [drag, setDrag] = useState<number | null>(null);
  const value = drag ?? stored;
  return (
    <SettingsRow
      label="Volume"
      description="Every cue, scaled together. 100% is the level each cue was tuned at."
      disabled={disabled || deviceMuted}
    >
      <div className="flex w-48 items-center gap-3 sm:w-64">
        <Slider
          value={value}
          min={0}
          max={1.5}
          step={0.05}
          disabled={disabled}
          aria-label="Sound volume"
          onValueChange={setDrag}
          onValueCommit={(v) => {
            setDrag(null);
            updateUI({ sound_volume: v });
            previewSoundCategory("chat");
          }}
        />
        <span className="w-10 shrink-0 text-right text-xs tabular-nums text-sol-text-muted">
          {Math.round(value * 100)}%
        </span>
      </div>
    </SettingsRow>
  );
}

function CategoryRow({ id, prefKey, label, desc, masterOn, deviceMuted }: {
  id: SoundCategory;
  prefKey: keyof ClientUI;
  label: string;
  desc: string;
  masterOn: boolean;
  deviceMuted: boolean;
}) {
  const on = useInboxStore((s) => s.clientState?.ui?.[prefKey] !== false);
  const snoozedUntil = useInboxStore((s) => (id === "chat" ? s.clientState?.ui?.chat_snooze_until ?? 0 : 0));
  const updateUI = useInboxStore((s) => s.updateClientUI);
  const snoozed = snoozedUntil > Date.now();
  return (
    <SettingsRow
      icon={CATEGORY_ICONS[id]}
      label={label}
      disabled={!masterOn || deviceMuted}
      description={
        <>
          {desc}
          {snoozed && (
            <span className="mt-0.5 block text-sol-orange">
              Snoozed until {new Date(snoozedUntil).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
              {" · "}
              <button
                type="button"
                className="underline underline-offset-2 hover:text-sol-text"
                onClick={() => updateUI({ chat_snooze_until: 0 })}
              >
                resume now
              </button>
            </span>
          )}
        </>
      }
    >
      <PreviewButton label={label} disabled={deviceMuted} onClick={() => previewSoundCategory(id)} />
      <Switch
        checked={on}
        disabled={!masterOn}
        onCheckedChange={(v) => updateUI({ [prefKey]: v } as Partial<ClientUI>)}
        aria-label={`${label} sounds`}
      />
    </SettingsRow>
  );
}

function PreviewButton({ label, disabled, onClick }: { label: string; disabled?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={`Preview the ${label} sound`}
      title={disabled ? "This device is muted" : "Hear it"}
      className="flex h-7 w-7 items-center justify-center rounded-md text-sol-text-dim transition-colors hover:bg-sol-cyan/10 hover:text-sol-cyan focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sol-cyan/50 disabled:pointer-events-none disabled:opacity-40"
    >
      <Play className="h-3.5 w-3.5" />
    </button>
  );
}

function WalkieSection({ deviceMuted }: { deviceMuted: boolean }) {
  const { open, setOpen } = useWalkieDoor();
  return (
    <SettingsSection
      title="Walkie"
      icon={Radio}
      description="Push-to-talk between teammates: live voice, out loud, the moment they say it."
    >
      <SettingsRow
        label="Let teammates talk to me"
        description={
          <>
            A teammate holding push-to-talk in your DM is heard out loud on the device you&apos;re at, the moment they say it. Turn this off and their voice message still arrives in the chat with its transcript — it just waits to be read.
            {deviceMuted && <span className="mt-0.5 block text-sol-orange">Never on this device while it&apos;s muted.</span>}
          </>
        }
        alignTop
      >
        <Switch checked={open} onCheckedChange={setOpen} aria-label="Let teammates talk to me" />
      </SettingsRow>
      <WalkieCuesBlock />
    </SettingsSection>
  );
}
