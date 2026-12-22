// The viewer's own settings that are not on the users row, registered in
// CLIENT_SYNC_REGISTRY by spread (store/clientSyncRegistry.ts): Settings ›
// Voice's sample counts and Settings › Phone.
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const SETTINGS_SYNC_SINGLETONS = {
  // The viewer's own voice samples (voiceprints.myVoiceprint): how many and
  // when, never the samples. The switch itself is currentUser.voice_id_enabled.
  // setVoiceIdEnabled (off) and deleteMyVoiceprints zero it on the draft first.
  myVoiceprint: {
    writtenBy: ["voiceprints"],
    persistence: { kind: "meta", key: "myVoiceprint" },
    hydration: { phase: "deferred", merge: "fill" },
    localFirst: true,
    sync: { kind: "singleton" },
    feeds: ["voiceprints.myVoiceprint"],
  },
  // Settings › Phone (channels.linqInbound.myPhone): the paired number, its
  // state, which kinds text the person, and whether a text would reach their
  // personal agent. Flat scalars, so each field the phoneSettingsSlice
  // actions write on the draft holds until its own echo. The pairing flips
  // to verified from this feed when the person's text arrives.
  myPhone: {
    writtenBy: ["channels.linqInbound"],
    persistence: { kind: "meta", key: "myPhone" },
    hydration: { phase: "deferred", merge: "fill" },
    localFirst: true,
    sync: { kind: "singleton" },
    feeds: ["channels.linqInbound.myPhone"],
  },
  // How long the person's temporary sessions may sit idle before they expire (sessionDelete.temporarySettings). One number,
  // painted from the draft by the temporarySlice's setTemporaryIdle until its echo.
  temporarySettings: {
    writtenBy: ["sessionDelete"],
    persistence: { kind: "meta", key: "temporarySettings" },
    hydration: { phase: "deferred", merge: "fill" },
    localFirst: true,
    sync: { kind: "singleton" },
    feeds: ["sessionDelete.temporarySettings"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;
