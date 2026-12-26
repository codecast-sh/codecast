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

/** Where the next clip fails while it is made, or null. */
let failAt: 'dir' | 'create' | 'write' | 'player' | 'listener' | null = null;
let dirExists = false;
let dirDeleteThrows = false;
let dirDeletes = 0;
/** When set, the platform's audio mode call waits for it: Stop can land inside it. */
let modeGate: Promise<void> | null = null;
const removed: string[] = [];
const boom = (what: string) => new Error(`native ${what} failed: /secret/path`);

const audioModule = {
  setAudioModeAsync: async (o: { playsInSilentMode: boolean }) => {
    log.push(`mode silent=${o.playsInSilentMode}`);
    if (modeGate) await modeGate;
  },
  createAudioPlayer: (src: { uri: string }) => {
    if (failAt === 'player') throw boom('player');
    log.push(`player ${src.uri}`);
    return {
      addListener: (_: string, cb: (s: { didJustFinish: boolean }) => void) => {
        if (failAt === 'listener') throw boom('listener');
        finishListener = cb;
        return { remove: () => log.push('unlisten') };
      },
      play: () => log.push('play'),
      pause: () => log.push('pause'),
      remove: () => log.push('remove'),
    };
  },
};
class FakeDirectory {
  constructor(public parent: unknown, public name: string) {}
  get exists() {
    return dirExists;
  }
  create() {
    if (failAt === 'dir') throw boom('folder');
    dirExists = true;
  }
  delete() {
    dirDeletes++;
    if (dirDeleteThrows) throw boom('folder delete');
    dirExists = false;
    files.clear();
  }
}
class FakeFile {
  uri: string;
  constructor(dir: FakeDirectory, name: string) {
    this.uri = `file:///cache/${dir.name}/${name}`;
  }
  create() {
    if (failAt === 'create') throw boom('create');
    files.add(this.uri);
  }
  write(bytes: Uint8Array) {
    if (failAt === 'write') throw boom('write');
    log.push(`write ${bytes.length}`);
  }
  delete() {
    // Like the real one: a file that is not there is an error.
    if (!files.delete(this.uri)) throw boom('delete');
    removed.push(this.uri);
  }
}
mock.module('../optionalNative', () => ({
  optionalNative: (name: string) => (native ? (name === 'ExpoAudio' ? audioModule : { File: FakeFile, Directory: FakeDirectory, Paths: { cache: 'cache' } }) : null),
}));
/** The app's state, held by the test: what the player asks at the moment of playing, and what it is told. */
let appState = 'active';
const appListeners = new Set<(s: string) => void>();
const setApp = (next: string) => {
  appState = next;
  for (const fn of [...appListeners]) fn(next);
};
mock.module('react-native', () => ({
  AppState: {
    get currentState() {
      return appState;
    },
    addEventListener: (_: string, fn: (s: string) => void) => {
      appListeners.add(fn);
      return { remove: () => void appListeners.delete(fn) };
    },
  },
}));
mock.module('../calls/callManager', () => ({ getCallSnapshot: () => ({ phase: callPhase }) }));
mock.module('../recorder', () => ({ getRecorderSnapshot: () => ({ phase: recorderPhase }) }));

const player = await import('./player');
const { readAloudAvailable, clearReadAloudClips } = await import('./available');
const { _resetDictationForTests, createDictation } = await import('@codecast/shared/contracts/dictation');
const { READ_ALOUD_CHANGED } = await import('@codecast/shared/contracts/readAloudPlayer');
const { READ_ALOUD_CUT_NOTE } = await import('@codecast/shared/contracts/readAloud');
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const convex = { action: (_fn: unknown, args: { message_id: string; chunk: number }) => remote(args) };
const clip = { ok: true, chunk: 0, chunks: 1, truncated: false, mime: 'audio/mpeg', audio: new Uint8Array([1, 2, 3]).buffer };

beforeEach(() => {
  player._resetReadAloudForTests();
  log.length = 0;
  files.clear();
  removed.length = 0;
  failAt = null;
  dirExists = false;
  dirDeleteThrows = false;
  dirDeletes = 0;
  modeGate = null;
  finishListener = null;
  native = true;
  callPhase = 'idle';
  recorderPhase = 'idle';
  appState = 'active';
  _resetDictationForTests();
  remote = async () => clip;
  player.bindReadAloudConvex(convex);
});

test('a clip is written, played, and its file is deleted when it finishes', async () => {
  expect(player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' })).toBeNull();
  await flush();
  expect(log).toContain('write 3');
  expect(log.some((l) => l.startsWith('player file:///cache/read-aloud/read-aloud-'))).toBe(true);
  expect(log).toContain('mode silent=true');
  expect(log).toContain('play');
  expect(files.size).toBe(1);
  expect(player.readAloudState()).toMatchObject({ messageId: 'm', phase: 'playing', voice: 'vendor' });
  finishListener!({ didJustFinish: true });
  await flush();
  expect(files.size).toBe(0);
  expect(player.readAloudState().phase).toBe('idle');
});

test('Stop pressed while the audio mode is being set means the clip never plays', async () => {
  let open!: () => void;
  modeGate = new Promise<void>((res) => (open = res));
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  expect(log).toContain('mode silent=true');
  expect(log).not.toContain('play');
  player.stopReadAloud();
  open();
  await flush();
  expect(log).not.toContain('play');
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

test('a fork whose temporary id became the real one keeps its voice, under the real id', async () => {
  player.startReadAloud({ conversationId: 'stub', messageId: 'm', text: 'Hi.' });
  await flush();
  player.handReadAloudOver('stub', 'real');
  player.stopReadAloudFor('stub');
  expect(player.readAloudState().phase).toBe('playing');
  player.stopReadAloudFor('real');
  await flush();
  expect(player.readAloudState().phase).toBe('idle');
});

test('handing over from a conversation that is not the one reading changes nothing', async () => {
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  player.handReadAloudOver('other', 'real');
  player.stopReadAloudFor('real');
  expect(player.readAloudState().phase).toBe('playing');
  player.stopReadAloudFor('c');
  await flush();
  expect(player.readAloudState().phase).toBe('idle');
});

test('no huddle, no voice', async () => {
  callPhase = 'connected';
  expect(player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' })).toBe('Not during a huddle');
  await flush();
  expect(log).toEqual([]);
  expect(player.readAloudState().phase).toBe('idle');
});

test('a binary without the audio or file module says to update and sends nothing', async () => {
  native = false;
  expect(readAloudAvailable()).toBe(false);
  expect(player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' })).toBe('Read aloud needs a newer app version');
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
test('a running recording refuses a press, and the audio mode is never set', async () => {
  for (const phase of ['starting', 'recording', 'finishing']) {
    recorderPhase = phase;
    expect(player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' })).toBe('Not while recording');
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

test('an open dictation refuses a press', async () => {
  const field = { getValue: () => '', getSelection: () => null, setValue() {} };
  const d = createDictation(field as never, { open: () => new Promise(() => {}) } as never, () => {});
  d.start();
  expect(player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' })).toBe('Not while dictating');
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

// A clip lives in a folder of its own, so one sweep can empty it.
test('a clip is written into its own folder of the cache', async () => {
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  expect([...files]).toHaveLength(1);
  expect([...files][0]).toMatch(/^file:\/\/\/cache\/read-aloud\/read-aloud-\d+-\d+\.mp3$/);
});

test('what a killed run left in the folder is deleted before the first clip plays', async () => {
  dirExists = true;
  files.add('file:///cache/read-aloud/read-aloud-old-1.mp3');
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  expect([...files].some((f) => f.includes('old'))).toBe(false);
  expect(files.size).toBe(1);
  expect(dirDeletes).toBe(1);
  // Once per process: the next clip does not sweep again.
  finishListener!({ didJustFinish: true });
  await flush();
  player.startReadAloud({ conversationId: 'c', messageId: 'm2', text: 'Hi.' });
  await flush();
  expect(dirDeletes).toBe(1);
});

test('the sweep at app start empties the folder once, and never throws', () => {
  dirExists = true;
  files.add('file:///cache/read-aloud/read-aloud-old-1.mp3');
  expect(() => clearReadAloudClips()).not.toThrow();
  expect(files.size).toBe(0);
  clearReadAloudClips();
  expect(dirDeletes).toBe(1);
  // A folder that will not go, a binary without the module and a folder that is not there.
  player._resetReadAloudForTests();
  dirExists = true;
  dirDeleteThrows = true;
  expect(() => clearReadAloudClips()).not.toThrow();
  player._resetReadAloudForTests();
  native = false;
  expect(() => clearReadAloudClips()).not.toThrow();
  player._resetReadAloudForTests();
  native = true;
  dirExists = false;
  dirDeletes = 0;
  clearReadAloudClips();
  expect(dirDeletes).toBe(0);
});

test('a clip that fails halfway while it is made leaves no file, whatever step failed', async () => {
  for (const step of ['dir', 'create', 'write', 'player', 'listener'] as const) {
    player._resetReadAloudForTests();
    player.bindReadAloudConvex(convex);
    log.length = 0;
    files.clear();
    failAt = step;
    player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
    await flush();
    expect(files.size).toBe(0);
    // One plain line, never the platform's words.
    expect(player.readAloudState()).toMatchObject({ phase: 'idle', error: 'Read aloud stopped' });
    expect(log).not.toContain('play');
    if (step === 'listener') expect(log).toContain('remove');
  }
});

test('starting another message while one plays deletes the first clip', async () => {
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  const first = [...files][0];
  player.startReadAloud({ conversationId: 'c', messageId: 'm2', text: 'Hi.' });
  await flush();
  expect(removed).toContain(first);
  expect(files.has(first!)).toBe(false);
  expect(files.size).toBe(1);
});

test('the app empties the clip folder when it starts', async () => {
  const layout = await Bun.file(new URL('../../app/_layout.tsx', import.meta.url)).text();
  expect(layout).toContain("import { clearReadAloudClips } from '@/lib/readAloud/available';");
  expect(layout).toMatch(/useEffect\(\(\) => \{ if \(!STORE_SHOTS\) clearReadAloudClips\(\); \}, \[\]\);/);
});

// The app in front: a voice never starts where nothing can stop it.

/** A service that answers each part when the test says so. */
function slowService() {
  const answers = new Map<number, (r: unknown) => void>();
  remote = (args) => new Promise((resolve) => answers.set(args.chunk, resolve));
  return { answer: (chunk: number, chunks = 1) => answers.get(chunk)!({ ...clip, chunk, chunks }) };
}
const started = () => log.filter((l) => l === 'play').length;

test('leaving the app while the first part loads ends the read, and the part that comes later plays nothing', async () => {
  const service = slowService();
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  expect(player.readAloudState().phase).toBe('loading');
  setApp('background');
  expect(player.readAloudState().phase).toBe('idle');
  service.answer(0);
  await flush();
  expect(started()).toBe(0);
  expect(files.size).toBe(0);
  setApp('active');
  await flush();
  expect(started()).toBe(0);
});

test('the control centre or a call banner (inactive) does not end a read that is loading, and its clip waits for the app', async () => {
  const service = slowService();
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  setApp('inactive');
  expect(player.readAloudState().phase).toBe('loading');
  service.answer(0);
  await flush();
  // The part is here, and the app is not in front: nothing sounds.
  expect(started()).toBe(0);
  expect(files.size).toBe(0);
  setApp('active');
  await flush();
  expect(started()).toBe(1);
  expect(player.readAloudState()).toMatchObject({ phase: 'playing', voice: 'vendor' });
  finishListener!({ didJustFinish: true });
  await flush();
  expect(player.readAloudState().phase).toBe('idle');
});

test('a clip that waits for the app is dropped when the app goes to the background instead', async () => {
  const service = slowService();
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  setApp('inactive');
  service.answer(0);
  await flush();
  setApp('background');
  await flush();
  expect(player.readAloudState().phase).toBe('idle');
  setApp('active');
  await flush();
  expect(started()).toBe(0);
});

test('the first clip arriving while the app is in the background is not played', async () => {
  const service = slowService();
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  appState = 'background';
  service.answer(0);
  await flush();
  expect(started()).toBe(0);
  expect(files.size).toBe(0);
  expect(player.readAloudState().phase).toBe('idle');
});

test('a clip that plays is left alone in the background (the phone is locked), and the next part that arrives there waits for the app', async () => {
  const service = slowService();
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  service.answer(0, 2);
  await flush();
  expect(started()).toBe(1);
  setApp('background');
  expect(player.readAloudState()).toMatchObject({ phase: 'playing', voice: 'vendor' });
  setApp('active');
  finishListener!({ didJustFinish: true });
  await flush();
  // Left in the gap between two parts: the second must not start over the Home screen.
  setApp('background');
  service.answer(1, 2);
  await flush();
  expect(started()).toBe(1);
  expect(player.readAloudState().phase).not.toBe('idle');
  setApp('inactive');
  await flush();
  expect(started()).toBe(1);
  setApp('active');
  await flush();
  expect(started()).toBe(2);
  finishListener!({ didJustFinish: true });
  await flush();
  expect(player.readAloudState().phase).toBe('idle');
});

test('a part that waits in the background is gone once the read is stopped', async () => {
  const service = slowService();
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  service.answer(0, 2);
  await flush();
  finishListener!({ didJustFinish: true });
  await flush();
  setApp('background');
  service.answer(1, 2);
  await flush();
  player.stopReadAloud();
  setApp('active');
  await flush();
  expect(started()).toBe(1);
});

test('a part that waited for the app is not played when the reply was replaced meanwhile', async () => {
  for (const [state, played] of [['background', true], ['inactive', false]] as const) {
    const service = slowService();
    let drift: 'replaced' | null = null;
    const before = started();
    player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.', drift: () => drift });
    await flush();
    if (played) {
      service.answer(0, 2);
      await flush();
      finishListener!({ didJustFinish: true });
      await flush();
    }
    setApp(state);
    service.answer(played ? 1 : 0, 2);
    await flush();
    drift = 'replaced';
    setApp('active');
    await flush();
    expect(started()).toBe(before + (played ? 1 : 0));
    expect(player.readAloudState()).toMatchObject({ phase: 'idle', error: played ? READ_ALOUD_CUT_NOTE : READ_ALOUD_CHANGED });
    expect(files.size).toBe(0);
  }
});

test('a read pressed again after the app came back starts as usual', async () => {
  const service = slowService();
  player.startReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  await flush();
  setApp('background');
  setApp('active');
  player.startReadAloud({ conversationId: 'c', messageId: 'm2', text: 'Again.' });
  await flush();
  service.answer(0);
  await flush();
  expect(started()).toBe(1);
});

// ── New replies, read by themselves ──────────────────────────────────────

test('a new reply is read when nothing plays, and the player says it started', async () => {
  expect(player.startAutoReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' })).toBe(true);
  await flush();
  expect(log).toContain('play');
  expect(player.readAloudState()).toMatchObject({ messageId: 'm', phase: 'playing' });
  expect(player.readAloudIsAuto()).toBe(true);
  finishListener!({ didJustFinish: true });
  await flush();
  expect(player.readAloudIsAuto()).toBe(false);
});

test('a new reply never cuts a read that plays, and does not move the voice to its conversation', async () => {
  player.startReadAloud({ conversationId: 'c1', messageId: 'pressed', text: 'One.' });
  await flush();
  expect(player.startAutoReadAloud({ conversationId: 'c2', messageId: 'new', text: 'Two.' })).toBe(false);
  expect(player.readAloudState().messageId).toBe('pressed');
  expect(player.readAloudIsAuto()).toBe(false);
  // The read that plays still belongs to the first conversation.
  player.stopReadAloudFor('c2');
  expect(player.readAloudState().phase).not.toBe('idle');
  player.stopReadAloudFor('c1');
  expect(player.readAloudState().phase).toBe('idle');
});

test('a new reply is not read with the app out of front, under a call, a recording or dictation, or where nothing can play it', async () => {
  const ask = () => player.startAutoReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' });
  appState = 'background';
  expect(ask()).toBe(false);
  appState = 'inactive';
  expect(ask()).toBe(false);
  appState = 'active';
  callPhase = 'connected';
  expect(ask()).toBe(false);
  callPhase = 'idle';
  recorderPhase = 'recording';
  expect(ask()).toBe(false);
  recorderPhase = 'idle';
  const field = { getValue: () => '', getSelection: () => null, setValue() {} };
  const d = createDictation(field as any, { open: () => new Promise(() => {}) } as any, () => {});
  d.start();
  expect(ask()).toBe(false);
  d.dispose();
  native = false;
  player._resetReadAloudForTests();
  expect(ask()).toBe(false);
  expect(log).not.toContain('play');
});

test('a failure of a new reply is silent: no line to show, and the day\'s allowance spent ends them quietly', async () => {
  remote = async () => ({ ok: false, reason: 'limited', error: 'x' });
  expect(player.startAutoReadAloud({ conversationId: 'c', messageId: 'm', text: 'Hi.' })).toBe(true);
  await flush();
  expect(player.readAloudState()).toMatchObject({ phase: 'idle', error: null });
  expect(player.startAutoReadAloud({ conversationId: 'c', messageId: 'm2', text: 'Again.' })).toBe(false);
  // A press still asks, and is told.
  expect(player.startReadAloud({ conversationId: 'c', messageId: 'm3', text: 'Pressed.' })).toBeNull();
  await flush();
  expect(player.readAloudState().error).toBe('Read aloud limit reached for today');
});
