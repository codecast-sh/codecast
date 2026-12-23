/**
 * Screenshots of a tab nobody is looking at.
 *
 * Chrome answers Page.captureScreenshot from the next frame its window draws,
 * and a window whose visible tab is still draws none. An agent's tab sits
 * behind that one, so its capture waits until something else moves: on a cloud
 * host's Chrome, where nothing does, it never answered (3 of 8 did, and the
 * page animating made no difference). A screencast makes Chrome draw the tab
 * itself, so a capture that has not answered at once gets a tiny one until it does.
 *
 * A debugger attachment carries one screencast, shared by every client of the
 * tab, and Chrome refuses a second start while it runs. So a viewer's own is
 * never replaced or stopped by a capture, and a viewer who starts during one
 * takes over: the tiny one stops, then theirs starts.
 */

/** A visible tab answers sooner than this and needs no help. */
export const DRAW_AFTER_MS = 300;

/** The client session whose screencast a tab carries. */
interface Viewer {
  sessionId: string;
  /** Settles once no screencast of ours is in the way of theirs. */
  clear: Promise<void>;
  /** Theirs has been sent, so the tab's frames are for clients. */
  started: boolean;
}

export class TabDraw {
  private viewers = new Map<number, Viewer>();
  /** Captures in progress that asked for frames, per tab. */
  private drawing = new Map<number, number>();
  /** Tabs whose running screencast is the captures' to stop. */
  private own = new Set<number>();

  constructor(
    private readonly send: (tabId: number, method: string, params: Record<string, unknown>) => Promise<unknown>,
    /** Does any client still hold the tab? A command to a released one would attach the debugger again. */
    private readonly held: (tabId: number) => boolean,
  ) {}

  /** Run a capture, drawing the tab if it does not answer at once. */
  async capture<T>(tabId: number, run: () => Promise<T>): Promise<T> {
    let drew = false;
    const timer = setTimeout(() => {
      drew = true;
      this.drawing.set(tabId, (this.drawing.get(tabId) ?? 0) + 1);
      this.draw(tabId);
    }, DRAW_AFTER_MS);
    try {
      return await run();
    } finally {
      clearTimeout(timer);
      if (drew) {
        const n = this.drawing.get(tabId)! - 1;
        if (n) this.drawing.set(tabId, n);
        else {
          this.drawing.delete(tabId);
          void this.undraw(tabId);
        }
      }
    }
  }

  /** Start a client's screencast with `run`, once a capture's is out of its way. */
  async view<T>(tabId: number, sessionId: string, run: () => Promise<T>): Promise<T | Record<string, never>> {
    const other = this.viewers.get(tabId);
    if (other) {
      // One client's screencast at a time: Chrome refuses this one, unless the other left meanwhile.
      await other.clear;
      return this.viewers.get(tabId) === other ? run() : this.view(tabId, sessionId, run);
    }
    const viewer: Viewer = { sessionId, clear: this.undraw(tabId), started: false };
    this.viewers.set(tabId, viewer);
    await viewer.clear;
    if (this.viewers.get(tabId) !== viewer) return {}; // stopped, or let go of the tab, before it began
    viewer.started = true;
    try {
      return await run();
    } catch (err) {
      if (this.viewers.get(tabId) === viewer) {
        this.viewers.delete(tabId);
        this.draw(tabId);
      }
      throw err;
    }
  }

  /** End a client's screencast: it asked to, or it let go of the tab. One still drawing a capture ends with the capture. */
  async unview(tabId: number, sessionId: string): Promise<void> {
    const viewer = this.viewers.get(tabId);
    if (viewer?.sessionId !== sessionId) return;
    this.viewers.delete(tabId);
    if (viewer.started) this.own.add(tabId);
    if (this.drawing.has(tabId)) this.draw(tabId);
    else await this.undraw(tabId);
  }

  /** Is this event from a screencast no client asked for? */
  isOwnEvent(tabId: number, method: string): boolean {
    return method.startsWith("Page.screencast") && !this.viewers.get(tabId)?.started;
  }

  /** The debugger let go of the tab, and its screencast ended with it. */
  forget(tabId: number): void {
    this.viewers.delete(tabId);
    this.own.delete(tabId);
  }

  /** Have Chrome draw a tab a capture waits on, unless a screencast already does. */
  private draw(tabId: number): void {
    if (!this.drawing.has(tabId) || this.viewers.has(tabId) || this.own.has(tabId) || !this.held(tabId)) return;
    this.own.add(tabId);
    void this.cast(tabId, "Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16 });
  }

  private async undraw(tabId: number): Promise<void> {
    if (this.own.delete(tabId) && this.held(tabId)) await this.cast(tabId, "Page.stopScreencast", {});
  }

  private async cast(tabId: number, method: string, params: Record<string, unknown>): Promise<void> {
    await this.send(tabId, method, params).catch(() => {}); // the capture or the viewer reports its own failure
  }
}
