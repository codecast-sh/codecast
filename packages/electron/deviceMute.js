// Mute this device: no sound out of this copy of the app, whatever the synced
// sound preferences say.
//
// It lives in this machine's settings.json, never in the roaming client prefs:
// a device that never set a roaming key adopts the server's value, so a mute
// kept there would silence every other machine of the person's too. It is for
// a machine nobody should hear, such as a home server.
//
// The gate is Chromium's own: every webContents the app owns is muted, so
// every cue, voice, walkie burst and video is silent without each audio path
// needing its own check. Native banners are posted silent (main.js reads
// isMuted()), since macOS adds their chime outside any webContents.
//
// Kept free of electron so it is unit-testable (deviceMute.test.js).

function createDeviceMute({ settings, allWebContents, broadcast }) {
  const isMuted = () => settings.load().deviceMuted === true;

  function apply(contents) {
    try {
      if (!contents.isDestroyed()) contents.setAudioMuted(isMuted());
    } catch {}
  }

  function set(muted) {
    settings.update({ deviceMuted: muted === true });
    for (const contents of allWebContents()) apply(contents);
    broadcast("device-muted-changed", isMuted());
    return isMuted();
  }

  return { isMuted, apply, set };
}

module.exports = { createDeviceMute };
