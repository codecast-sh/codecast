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
 * tab, so a viewer's own is never replaced or stopped here.
 */

/** A visible tab answers sooner than this and needs no help. */
export const DRAW_AFTER_MS = 300;

export class TabDraw {
  /** Tabs a client is screencasting. */
  private viewed = new Set<number>();
  /** Captures in progress that asked for frames, per tab. */
  private drawing = new Map<number, number>();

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
      const n = this.drawing.get(tabId) ?? 0;
      this.drawing.set(tabId, n + 1);
      if (!n && !this.viewed.has(tabId)) this.cast(tabId, "Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16 });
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
          if (!this.viewed.has(tabId)) this.cast(tabId, "Page.stopScreencast", {});
        }
      }
    }
  }

  /** Note a client's own screencast. False when its stop must wait for a capture, which then sends it. */
  forward(tabId: number, method: string): boolean {
    if (method === "Page.startScreencast") this.viewed.add(tabId);
    if (method !== "Page.stopScreencast") return true;
    this.viewed.delete(tabId);
    return !this.drawing.has(tabId);
  }

  /** Is this event from a screencast no client asked for? */
  isOwnEvent(tabId: number, method: string): boolean {
    return method.startsWith("Page.screencast") && !this.viewed.has(tabId);
  }

  /** The debugger let go of the tab, and its screencast ended with it. */
  forget(tabId: number): void {
    this.viewed.delete(tabId);
  }

  private cast(tabId: number, method: string, params: Record<string, unknown>): void {
    if (this.held(tabId)) this.send(tabId, method, params).catch(() => {}); // the capture reports its own failure
  }
}
