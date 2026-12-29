// The microphone tap outside a call. WebRTC records only once a call publishes
// a track, so dictation's tap has to start the microphone itself, and stop only
// a microphone it started: a huddle's is not its own.
import { beforeEach, expect, mock, test } from 'bun:test';

const calls: string[] = [];
let recording = false;
let startFails = false;
let emit: (e: { id: string; data: string }) => void = () => {};
const native = {
  LivekitReactNativeModule: {
    createAudioSinkListener: () => (calls.push('listen'), 'tag'),
    deleteAudioSinkListener: () => void calls.push('unlisten'),
  },
  WebRTCModule: { audioDeviceModuleStartLocalRecording() {} } as Record<string, unknown>,
};
const platform = { OS: 'ios' };
mock.module('react-native', () => ({
  Platform: platform,
  NativeModules: native,
  NativeEventEmitter: class {
    addListener(_: string, fn: typeof emit) {
      emit = fn;
      return { remove() {} };
    }
  },
}));
mock.module('./calls/livekitNative', () => ({ callsNativeAvailable: () => true, ensureLivekitGlobals: () => (calls.push('globals'), true) }));
mock.module('@codecast/web/lib/calls/asrPipe', () => ({ openAsrPcmSession: () => ({}) }));
mock.module('@livekit/react-native-webrtc', () => ({
  mediaDevices: { getUserMedia: async () => ({ getAudioTracks: () => [{ id: 't' }], getTracks: () => [{ stop: () => void calls.push('track stop') }] }) },
  AudioDeviceModule: {
    isRecording: () => recording,
    startLocalRecording: async () => {
      calls.push('mic on');
      if (startFails) throw new Error('refused');
    },
    stopLocalRecording: async () => void calls.push('mic off'),
  },
}));
const { micTapSupported, openMicTap } = await import('./asrCapture');

beforeEach(() => {
  calls.length = 0;
  recording = startFails = false;
  platform.OS = 'ios';
  native.WebRTCModule.audioDeviceModuleStartLocalRecording = () => {};
});

test('outside a call the tap starts the microphone, hears it, and stops it once', async () => {
  const opened = await openMicTap({ startMic: true });
  if (!('tap' in opened)) throw new Error('no tap');
  expect(calls).toEqual(['listen', 'globals', 'mic on']);
  const heard: number[][] = [];
  opened.tap.setSink((samples, rate) => heard.push([samples.length, rate]));
  emit({ id: 'tag', data: btoa('\0'.repeat(960)) });
  expect(heard).toEqual([[480, 48_000]]);
  opened.tap.close();
  opened.tap.close();
  expect(calls.slice(3)).toEqual(['mic off', 'unlisten', 'track stop']);
});

test("a huddle's microphone is neither started nor stopped", async () => {
  recording = true;
  for (const opts of [{ startMic: true }, undefined]) {
    const opened = await openMicTap(opts);
    if ('tap' in opened) opened.tap.close();
  }
  expect(calls.filter((c) => c.startsWith('mic'))).toEqual([]);
});

test('a microphone that will not start is a refusal, with nothing left open', async () => {
  startFails = true;
  expect(await openMicTap({ startMic: true })).toEqual({ unavailable: 'transient' });
  expect(calls).toEqual(['listen', 'globals', 'mic on', 'unlisten', 'track stop']);
});

test('an iOS binary that cannot start the microphone needs an update', () => {
  expect(micTapSupported()).toBe(true);
  native.WebRTCModule.audioDeviceModuleStartLocalRecording = undefined;
  expect(micTapSupported()).toBe(false);
});
