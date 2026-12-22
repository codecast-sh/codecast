// The phone's Read aloud player: a clip is written to the cache folder only
// while it plays, the voice never starts over a huddle or where nothing can
// play it, and Stop ends the clip and deletes its file.
import { beforeEach, expect, mock, test } from 'bun:test';

const log: string[] = [];
const files = new Set<string>();
let finishListener: ((s: { didJustFinish: boolean }) => void) | null = null;
let native = true;
let callPhase = 'idle';
let recorderPhase = 'idle';
let remote: (args: { message_id: string; chunk: number }) => Promise<unknown> = async () => ({ ok: false, reason: 'unconfigured', error: 'x' });

const audioModule = {
  setAudioModeAsync: async (o: { playsInSilentMode: boolean }) => void log.push(`mode silent=${o.playsInSilentMode}`),
  createAudioPlayer: (src: { uri: string }) => {
    log.push(`player ${src.uri}`);
    return {
      addListener: (_: string, cb: (s: { didJustFinish: boolean }) => void) => {
        finishListener = cb;
        return { remove: () => log.push('unlisten') };
      },
      play: () => log.push('play'),
      pause: () => log.push('pause'),
      remove: () => log.push('remove'),
    };
  },
};
class FakeFile {
  uri: string;
  constructor(_dir: unknown, name: string) {
    this.uri = `file:///cache/${name}`;
  }
  create() {
    files.add(this.uri);
  }
  write(bytes: Uint8Array) {
    log.push(`write ${bytes.length}`);
  }
  delete() {
    files.delete(this.uri);
  }
}
mock.module('../optionalNative', () => ({
  optionalNative: (name: string) => (native ? (name === 'ExpoAudio' ? audioModule : { File: FakeFile, Paths: { cache: 'cache' } }) : null),
}));
mock.module('../calls/callManager', () => ({ getCallSnapshot: () => ({ phase: callPhase }) }));
mock.module('../recorder', () => ({ getRecorderSnapshot: () => ({ phase: recorderPhase }) }));

const player = await import('./player');
const { readAloudAvailable } = await import('./available');
const { _resetDictationForTests, createDictation } = await import('@codecast/shared/contracts/dictation');
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const convex = { action: (_fn: unknown, args: { message_id: string; chunk: number }) => remote(args) };
const clip = { ok: true, chunk: 0, chunks: 1, truncated: false, mime: 'audio/mpeg', audio: new Uint8Array([1, 2, 3]).buffer };

beforeEach(() => {
  player._resetReadAloudForTests();
  log.length = 0;
  files.clear();
  finishListener = null;
  native = true;
  callPhase = 'idle';
  recorderPhase = 'idle';
  _resetDictationForTests();
  remote = async () => clip;
  player.bindReadAloudConvex(convex);
});

test('a clip is written, played, and its file is deleted when it finishes', async () => {
  expect(player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' })).toBeNull();
  await flush();
  expect(log).toContain('write 3');
  expect(log.some((l) => l.startsWith('player file:///cache/read-aloud-'))).toBe(true);
  expect(log).toContain('mode silent=true');
  expect(log).toContain('play');
  expect(files.size).toBe(1);
  expect(player.readAloudState()).toMatchObject({ messageId: 'm', phase: 'playing', voice: 'vendor' });
  finishListener!({ didJustFinish: true });
  await flush();
  expect(files.size).toBe(0);
  expect(player.readAloudState().phase).toBe('idle');
});

test('Stop ends the clip and deletes the file', async () => {
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  player.stopReadAloud();
  await flush();
  expect(log).toContain('pause');
  expect(log).toContain('remove');
  expect(files.size).toBe(0);
  expect(player.readAloudState().phase).toBe('idle');
});

test('leaving the conversation stops its voice, another conversation leaves it alone', async () => {
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  player.stopReadAloudFor('other');
  expect(player.readAloudState().phase).toBe('playing');
  player.stopReadAloudFor('c');
  await flush();
  expect(player.readAloudState().phase).toBe('idle');
});

test('no huddle, no voice', async () => {
  callPhase = 'connected';
  expect(player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' })).toBe('Not during a huddle');
  player.enqueueReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  expect(log).toEqual([]);
  expect(player.readAloudState().phase).toBe('idle');
});

test('a binary without the audio or file module says to update and sends nothing', async () => {
  native = false;
  expect(readAloudAvailable()).toBe(false);
  expect(player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' })).toBe('Read aloud needs a newer app version');
  player.enqueueReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  expect(player.readAloudState().phase).toBe('idle');
});

test('no key on the server: no voice here, said in one line', async () => {
  remote = async () => ({ ok: false, reason: 'unconfigured', error: 'Read aloud is not configured' });
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  expect(player.readAloudState()).toMatchObject({ phase: 'idle', error: 'No voice available here' });
  expect(files.size).toBe(0);
});

test('a team the vendor may not receive: one line, nothing played', async () => {
  remote = async () => ({ ok: false, reason: 'refused', error: 'x' });
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  expect(player.readAloudState()).toMatchObject({ phase: 'idle', error: "Read aloud isn't available for this team" });
});

// A room recording is the audio session's owner: setting the mode for playback
// ends it, so nothing here touches the audio session while one runs.
test('a running recording refuses a press and a new reply, and the audio mode is never set', async () => {
  for (const phase of ['starting', 'recording', 'finishing']) {
    recorderPhase = phase;
    expect(player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' })).toBe('Not while recording');
    player.enqueueReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  }
  await flush();
  expect(log).toEqual([]);
  expect(player.readAloudState().phase).toBe('idle');
});

test('a recording that starts while the clip is on its way never gets the audio mode', async () => {
  remote = async () => {
    recorderPhase = 'recording';
    return clip;
  };
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  expect(log.filter((l) => l.startsWith('mode') || l === 'play')).toEqual([]);
  expect(files.size).toBe(0);
  expect(player.readAloudState().phase).toBe('idle');
});

test('an open dictation refuses a press and a new reply', async () => {
  const field = { getValue: () => '', getSelection: () => null, setValue() {} };
  const d = createDictation(field as never, { open: () => new Promise(() => {}) } as never, () => {});
  d.start();
  expect(player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' })).toBe('Not while dictating');
  player.enqueueReadAloud({ conversationId: 'c', messageId: 'm2', text: 'Hi.' });
  await flush();
  expect(log).toEqual([]);
  d.dispose();
});

// Screens stack: a pushed screen keeps the first one mounted, and when it pops
// only its own cleanup runs. The client has to survive that.
test('the client stays while any screen that took it is mounted', async () => {
  player._resetReadAloudForTests();
  const releaseA = player.bindReadAloudConvex(convex);
  const releaseB = player.bindReadAloudConvex(convex);
  releaseB();
  releaseB();
  player.startReadAloud({ conversationId: 'A', messageId: 'm', text: 'Hi.' });
  await flush();
  expect(player.readAloudState().phase).toBe('playing');
  player.stopReadAloud();
  releaseA();
  expect(player.startReadAloud({ conversationId: 'A', messageId: 'm2', text: 'Hi.' })).toBeNull();
  await flush();
  expect(player.readAloudState()).toMatchObject({ phase: 'idle', error: 'Read aloud failed' });
});
