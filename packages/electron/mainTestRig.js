// The stand-in Electron that main.js is exercised against.
//
// Shared by every *.main.test.js: main.js decides window construction options
// and a handful of runtime calls that must move together (float,
// click-through, resizable, bounds), and all of them are ordinary function
// calls — so the tests load main.js with this recorder in Electron's place
// and read what it asked for.
//
// No window is ever created: `BrowserWindow` here is a recorder. That is the
// point — a window a test opened would be a window somebody could see.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const MAIN = require.resolve("./main.js");
const ELECTRON = require.resolve("electron");

/** Every call a BrowserWindow was asked to make, in order. */
class FakeWindow {
  static nextId = 1;
  constructor(options) {
    this.options = options;
    this.calls = [];
    this.destroyed = false;
    this.events = new Map();
    this.bounds = {
      x: options.x ?? 0,
      y: options.y ?? 0,
      width: options.width ?? 0,
      height: options.height ?? 0,
    };
    this.contentSize = [this.bounds.width, this.bounds.height];
    this.resizable = options.resizable !== false;
    this.zoom = options.webPreferences?.zoomFactor ?? 1;
    // Real windows are born hidden when `show: false` and only appear on
    // show()/showInactive(); the faces overlay's yield depends on this.
    this.visible = options.show !== false;
    this.webContents = Object.assign(new EventEmitter(), {
      id: FakeWindow.nextId++,
      isDestroyed: () => this.destroyed,
      isCrashed: () => false,
      send: () => {},
      setZoomFactor: (z) => {
        this.zoom = z;
      },
      getZoomFactor: () => this.zoom,
      executeJavaScript: () => Promise.resolve(),
      setWindowOpenHandler: () => {},
      getURL: () => this.url ?? "https://codecast.sh/",
      reloadIgnoringCache: () => {},
      reload: () => this.record("reload"),
      isLoadingMainFrame: () => false,
      openDevTools: () => {},
      session: { clearCache: () => Promise.resolve() },
    });
    this.webContents.mainFrame = { url: "https://codecast.sh/" };
  }
  record(name, ...args) {
    this.calls.push([name, ...args]);
  }
  did(name) {
    return this.calls.filter((c) => c[0] === name).map((c) => c.slice(1));
  }
  last(name) {
    const all = this.did(name);
    return all.length ? all[all.length - 1] : null;
  }
  isDestroyed() {
    return this.destroyed;
  }
  destroy() {
    this.destroyed = true;
    this.webContents.emit("destroyed");
    this.emit("closed");
  }
  isMinimized() {
    return false;
  }
  isFocused() {
    return false;
  }
  isVisible() {
    return this.visible;
  }
  restore() {}
  hide() {
    this.record("hide");
    this.visible = false;
  }
  setTitle() {}
  on(event, cb) {
    this.events.set(event, cb);
  }
  once(event, cb) {
    this.events.set(event, cb);
  }
  emit(event, ...args) {
    this.events.get(event)?.(...args);
  }
  loadURL(url) {
    this.url = url;
    this.webContents.mainFrame.url = url;
    this.record("loadURL", url);
  }
  show() {
    this.record("show");
    this.visible = true;
  }
  showInactive() {
    this.record("showInactive");
    this.visible = true;
  }
  focus() {
    this.record("focus");
  }
  close() {
    this.record("close");
    const ev = {
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    this.emit("close", ev);
    if (ev.defaultPrevented) return;
    this.destroyed = true;
    this.emit("closed");
  }
  setResizable(on) {
    this.resizable = on;
    this.record("setResizable", on);
  }
  isResizable() {
    return this.resizable;
  }
  setAlwaysOnTop(on, level) {
    this.record("setAlwaysOnTop", on, level);
  }
  isAlwaysOnTop() {
    const l = this.last("setAlwaysOnTop");
    return !!(l && l[0]);
  }
  setVisibleOnAllWorkspaces(on, opts) {
    this.record("setVisibleOnAllWorkspaces", on, opts);
  }
  setIgnoreMouseEvents(on, opts) {
    this.record("setIgnoreMouseEvents", on, opts);
  }
  setMinimumSize(w, h) {
    this.record("setMinimumSize", w, h);
  }
  setBounds(b) {
    this.record("setBounds", b);
    if (!this.resizable) throw new Error("setBounds on a non-resizable window");
    this.bounds = { ...this.bounds, ...b };
    // A frameless window's content is its bounds.
    if (b && b.width && b.height) this.contentSize = [b.width, b.height];
  }
  getBounds() {
    return { ...this.bounds };
  }
  setContentSize(w, h) {
    this.record("setContentSize", w, h);
    if (!this.resizable) throw new Error("setContentSize on a non-resizable window");
    this.contentSize = [w, h];
    this.bounds = { ...this.bounds, width: w, height: h };
  }
  getContentSize() {
    return [...this.contentSize];
  }
  getSize() {
    return [this.bounds.width, this.bounds.height];
  }
  setPosition(x, y) {
    this.record("setPosition", x, y);
    this.bounds = { ...this.bounds, x, y };
  }
  getPosition() {
    return [this.bounds.x, this.bounds.y];
  }
}

const cursorReads = { count: 0 };

function fakeElectron({ packaged = false, profile = {} } = {}) {
  let ready;
  let resolveReady;
  ready = new Promise((resolve) => { resolveReady = resolve; });
  const windows = [];
  const handlers = new Map();
  const listeners = new Map();
  const shortcuts = new Map();
  const focus = { window: null };
  // What the session was asked, in order: flush, relaunch and exit.
  const order = [];
  const app = {
    name: "",
    setPath: () => {},
    getPath: () => harness.userData,
    commandLine: { appendSwitch: () => {} },
    on: (event, cb) => listeners.set(event, cb),
    once: () => {},
    // Never resolves unless a test calls rig.ready(): the startup block is opt-in.
    whenReady: () => ready,
    getVersion: () => "0.0.0-test",
    setAboutPanelOptions: () => {},
    isPackaged: packaged,
    dock: { setIcon: () => {}, setMenu: () => {} },
    requestSingleInstanceLock: () => true,
    setAsDefaultProtocolClient: () => {},
    setAppUserModelId(id) {
      this.appUserModelId = id;
    },
    isDefaultProtocolClient: () => true,
    hides: 0,
    hide() {
      this.hides += 1;
    },
    focus: () => {},
    relaunches: 0,
    relaunch() {
      this.relaunches += 1;
      order.push("relaunch");
    },
    exit(code) {
      // The page that was loaded until now gets its last writes in before the process is gone.
      hooks.onExit?.();
      order.push(`exit:${code}`);
    },
  };
  // What the shell asked of the app menu and of the native dialogs: each
  // built menu template, each box shown (answered with `dialogs.answer`, the
  // index of the button pressed), and each origin whose storage was cleared.
  const menus = [];
  const dialogs = { boxes: [], answer: 0 };
  const cleared = [];
  // The default session's storage as Chromium keeps it: cookies (domain, hostOnly,
  // path, name) and one row per origin and storage type, plus every clear asked.
  // `profile` carries them over a restart, as the profile directory does: pass the same one to the next loadShell.
  const jar = profile.jar ?? [];
  const storage = profile.storage ?? [];
  const clears = [];
  // What a test hangs on the run: `onExit` is the page writing storage just before the process ends.
  const hooks = {};
  const beforeSend = [];
  const hostOf = (url) => new URL(url).hostname;
  const bare = (c) => c.domain.replace(/^\./, "");
  const sentTo = (c, host) => (c.hostOnly ? c.domain === host : host === bare(c) || host.endsWith(`.${bare(c)}`));
  const dropCookies = (match) => {
    for (let i = jar.length - 1; i >= 0; i--) if (match(jar[i])) jar.splice(i, 1);
  };
  const ALL_STORAGES = ["cookies", "filesystem", "indexdb", "localstorage", "shadercache", "serviceworkers", "cachestorage"];
  const cookies = {
    // As Chromium does: a url finds every cookie that would be sent to it, the parent domain's included.
    get: async (filter) => jar.filter((c) => (!filter.url || (sentTo(c, hostOf(filter.url)) && new URL(filter.url).pathname.startsWith(c.path))) && (!filter.domain || bare(c) === filter.domain || bare(c).endsWith(`.${filter.domain}`)) && (!filter.name || c.name === filter.name)).map((c) => ({ ...c })),
    remove: async (url, name) => dropCookies((c) => c.name === name && sentTo(c, hostOf(url)) && new URL(url).pathname.startsWith(c.path)),
    flushStore: async () => { order.push("flushCookies"); },
  };
  const BrowserWindow = class extends FakeWindow {
    constructor(options) {
      super(options);
      windows.push(this);
    }
    static getAllWindows() {
      return windows.filter((w) => !w.destroyed);
    }
    static getFocusedWindow() {
      return focus.window;
    }
    static fromWebContents(wc) {
      return windows.find((w) => w.webContents === wc) ?? null;
    }
  };
  const noop = () => {};
  const electron = {
    app,
    BrowserWindow,
    Menu: { buildFromTemplate: (template) => { menus.push(template); return {}; }, setApplicationMenu: noop },
    dialog: { showMessageBox: async (opts) => { dialogs.boxes.push(opts); return { response: dialogs.answer }; } },
    Tray: class {
      setToolTip() {}
      setContextMenu() {}
      on() {}
    },
    globalShortcut: {
      register: (acc, cb) => {
        shortcuts.set(acc, cb);
        return true;
      },
      unregisterAll: () => shortcuts.clear(),
    },
    ipcMain: {
      handle: (channel, cb) => handlers.set(channel, cb),
      on: (channel, cb) => handlers.set(channel, cb),
      removeHandler: (channel) => handlers.delete(channel),
    },
    nativeImage: { createFromPath: () => ({ setTemplateImage: noop, isEmpty: () => true }) },
    shell: { openExternal: noop, showItemInFolder: noop },
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 }, workAreaSize: { width: 1600, height: 1000 } }),
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 }, workAreaSize: { width: 1600, height: 1000 }, scaleFactor: 2 }),
      getCursorScreenPoint: () => {
        cursorReads.count += 1;
        return { x: 400, y: 400 };
      },
      on: noop,
    },
    Notification: class {
      static isSupported() {
        return false;
      }
    },
    session: { defaultSession: { setPermissionRequestHandler: noop, setCertificateVerifyProc: noop, setPermissionCheckHandler: noop, setDisplayMediaRequestHandler: noop, setDevicePermissionHandler: noop, webRequest: { onHeadersReceived: noop, onBeforeSendHeaders: (filter, handler) => { beforeSend.push({ filter, handler }); } }, cookies, clearStorageData: async (opts) => {
      cleared.push(opts.origin);
      clears.push(opts);
      const types = opts.storages ?? ALL_STORAGES;
      // Chromium's origin filter for cookies takes every cookie that would be sent to that URL: no port, parent domains too.
      if (types.includes("cookies")) dropCookies((c) => sentTo(c, hostOf(opts.origin)));
      for (let i = storage.length - 1; i >= 0; i--) if (storage[i].origin === opts.origin && types.includes(storage[i].type)) storage.splice(i, 1);
    }, flushStorageData() { this.flushes = (this.flushes ?? 0) + 1; order.push("flush"); } } },
    // Not a cipher: a sealed form that is not the typed value, so the settings file never holds one in the clear.
    safeStorage: { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "keychain", encryptString: (s) => Buffer.from(`sealed:${s}`), decryptString: (b) => b.toString().replace(/^sealed:/, "") },
    powerMonitor: { on: noop },
    desktopCapturer: { getSources: async () => [] },
  };
  return { electron, windows, handlers, listeners, shortcuts, focus, menus, dialogs, cleared, jar, storage, clears, beforeSend, order, hooks, resolveReady };
}

/**
 * The per-test lifecycle, owned here so every main-process test file runs the
 * same way: a fresh temp userData per test, main.js re-required against the
 * stand-in, and every timer the shell started stopped on the way out (they
 * belong to a process that normally lives for hours).
 */
const timers = [];
function trackTimers() {
  const realInterval = globalThis.setInterval;
  const realTimeout = globalThis.setTimeout;
  globalThis.setInterval = (...args) => {
    const t = realInterval(...args);
    timers.push(() => clearInterval(t));
    return t;
  };
  globalThis.setTimeout = (...args) => {
    const t = realTimeout(...args);
    timers.push(() => clearTimeout(t));
    return t;
  };
  return () => {
    globalThis.setInterval = realInterval;
    globalThis.setTimeout = realTimeout;
  };
}
const harness = {
  userData: null,

  setup() {
    harness.userData = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-mainrig-"));
  },

  teardown() {
    while (timers.length) timers.pop()();
    delete require.cache[MAIN];
    delete require.cache[ELECTRON];
    fs.rmSync(harness.userData, { recursive: true, force: true });
  },

  /**
   * Load main.js against the stand-in, from a clean settings file, and make
   * the main window the way the shell itself does — `activate` is the app's
   * own "there is no window, make one" path. `packaged` is what the shell
   * reads off app.isPackaged: an installed build rather than a from-source run.
   */
  loadShell(settings = {}, { packaged = false, profile } = {}) {
    const rig = fakeElectron({ packaged, profile });
    fs.writeFileSync(path.join(harness.userData, "settings.json"), JSON.stringify(settings));
    require.cache[ELECTRON] = { id: ELECTRON, filename: ELECTRON, loaded: true, exports: rig.electron };
    delete require.cache[MAIN];
    // The shell's installed-apps host is chosen when main.js loads. Here it is the Electron-window one on
    // every platform, as on Linux: the macOS host starts shims and listens on a socket, which a rig run has no use for.
    process.env.CODECAST_APPS_HOST = "electron";
    // A packaged app on macOS finds its helpers under process.resourcesPath, which a plain node run lacks: the
    // meeting poller reads it on its first tick. A folder that holds nothing makes it find no helper, and it stays set because that tick can finish after a test ends.
    process.resourcesPath = path.join(harness.userData, "resources");
    const restore = trackTimers();
    try {
      require(MAIN);
      rig.listeners.get("activate")();
    } finally {
      restore();
    }
    rig.mainWindow = rig.windows[rig.windows.length - 1];
    rig.event = (wc = rig.mainWindow.webContents) => ({ sender: wc, senderFrame: wc.mainFrame });
    // Runs app.whenReady()'s startup block, which no other test does; its timers are stopped on teardown like the rest.
    rig.ready = async () => {
      const restore = trackTimers();
      try {
        rig.resolveReady();
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        restore();
      }
    };
    return rig;
  },

  readSettings() {
    return JSON.parse(fs.readFileSync(path.join(harness.userData, "settings.json"), "utf8"));
  },
};

/** The call window, opened the way the renderer opens it. */
function openCallWindow(rig, room = "dm:a:b", opts = { mic: true }) {
  rig.handlers.get("open-call-panel")(rig.event(), room, opts);
  const win = rig.windows[rig.windows.length - 1];
  const sender = rig.event(win.webContents);
  return { win, sender };
}

/** The faces overlay, opened the way the people window's button opens it. */
function openFacesWindow(rig) {
  rig.handlers.get("open-faces-window")(rig.event());
  const win = rig.windows[rig.windows.length - 1];
  const sender = rig.event(win.webContents);
  return { win, sender };
}

module.exports = { FakeWindow, fakeElectron, harness, cursorReads, openCallWindow, openFacesWindow };
