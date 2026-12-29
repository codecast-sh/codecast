// Types for a codecast mod's hooks module: `import { ... } from "codecast-mod"`.
// `cast mod new` writes this file into the mod's folder and `cast mod build`
// resolves the import to the SDK, so the editor and the bundle agree. This file
// is also the API reference: every event, every `$` method and every element.

declare module "codecast-mod" {
  // ---------------------------------------------------------------- registering

  /**
   * The hooks module exports `register(on)`. `on(event, matcher?, hook)` adds a
   * hook; hooks for one event run as a chain in the order registered.
   *
   *   export const register: Register = (on) => {
   *     on("ui.render", { pane: "main" }, async ($, e) => <Text>hello</Text>);
   *     on("command.run", { command: "ping" }, async ($) => $.ui.toast("pong"));
   *   };
   */
  export type Register = (on: On) => void | Promise<void>;

  export interface On {
    (event: "mod.start", hook: Hook<{ context: Context }, void>): void;
    (event: "ui.render", matcher: { pane: string } | { fence: string } | { sidebar: string } | { object: string }, hook: Hook<RenderEvent, Node>): void;
    (event: "ui.render", hook: Hook<RenderEvent, Node>): void;
    /**
     * An external kind's row, live: answer with what its pill, hover card and page show. Return
     * undefined while it loads (read it through $.local.get or $.data and the pill redraws when it
     * lands), null when the id names nothing.
     */
    (event: "object.resolve", matcher: { object: string }, hook: Hook<ResolveEvent, ResolvedObject | null | undefined>): void;
    (event: "object.resolve", hook: Hook<ResolveEvent, ResolvedObject | null | undefined>): void;
    (event: "command.run", matcher: { command: string }, hook: Hook<{ command: string }, void>): void;
    (event: "command.run", hook: Hook<{ command: string }, void>): void;
    (event: "session.state", hook: Hook<SessionStateEvent, void>): void;
    (event: "session.state", matcher: Partial<SessionStateEvent>, hook: Hook<SessionStateEvent, void>): void;
    (event: "data.change", hook: Hook<{ collection: Collection }, void>): void;
    (event: "data.change", matcher: { collection: Collection }, hook: Hook<{ collection: Collection }, void>): void;
    /**
     * Draw a theme's live scene: the manifest theme with this id has a `backdrop`. It runs in a frame of
     * its own, full-window behind the app, while that theme is on. The frame reaches no network and `$`
     * answers nothing there: draw from the code and data the module carries. Use e.loop for motion.
     */
    (event: "theme.backdrop", matcher: { theme: string }, hook: Hook<BackdropEvent, void>): void;
  }

  export type BackdropEvent = {
    /** The theme's id. */
    theme: string;
    /** The mode on screen; the scene is drawn again when it changes. */
    mode: "light" | "dark";
    /** Full-window, sized in device pixels (width and height below times dpr). Draw in 2d or webgl. */
    canvas: HTMLCanvasElement;
    width: number;
    height: number;
    dpr: number;
    /** The person asked for reduced motion: e.loop draws one still frame (and again on resize). */
    reducedMotion: boolean;
    /** Calls fn every frame with ms since the start and since the last frame; returns a stop. */
    loop(fn: (t: number, dt: number) => void): () => void;
    /** The window resized: the canvas is already resized, in CSS pixels times dpr. */
    onResize(fn: (width: number, height: number, dpr: number) => void): () => void;
  };

  /**
   * Every hook is `($, e, next)`. `$` is the codecast API, bound to this
   * dispatch. `e` is the event, frozen. `next(e?)` runs the hooks after this one
   * and then codecast's own behaviour: return it unchanged to pass, call it with
   * a changed event to rewrite what the rest see, or return without calling it
   * to answer the event yourself.
   */
  export type Hook<E, R> = ($: Api, e: Readonly<E>, next: (e?: E) => Promise<R>) => R | Promise<R>;

  /** Which external object to resolve: `object` is the kind's prefix, `id` the other system's id as written after it (8 hex or a whole uuid; the slug, for a kind with ids: "slug"). */
  export type ResolveEvent = { object: string; id: string; context: Context };
  /** An external object's row. Fields are the kind's declared fields; the page's own drawing still comes from ui.render { object }, with this row as props.object. */
  export type ResolvedObject = { title: string; status?: string; fields?: Record<string, unknown>; body?: string };

  export type RenderEvent = {
    surface: "pane" | "fence" | "sidebar" | "object";
    /** The pane id, when surface is "pane". */
    pane?: string;
    /** The fence's language, when surface is "fence". */
    fence?: string;
    sidebar?: string;
    /** The kind's prefix, when surface is "object": draw the top of that kind's object page. */
    object?: string;
    /**
     * For a fence: { code, meta } (the block's text only; which message or session it came from is not
     * passed, so a block that needs it carries it in its own text). For a pane: whatever
     * `$.ui.open(pane, props)` passed, plus `query`, and `embedded: true` when the pane is drawn
     * inside a message (its link alone on a line): a good moment for a compact layout.
     * For an object: { object }, the row.
     */
    props: Record<string, any>;
    context: Context;
  };

  export type SessionStateEvent = { id: string; title?: string; from: string | null; to: string; project?: string };

  export type Context = {
    user: { id: string; name?: string; email?: string } | null;
    team: { id: string; name?: string } | null;
    surface: "web" | "desktop" | "mobile";
    theme: "dark" | "light";
  };

  // ---------------------------------------------------------------- $

  /** What `$.data` reads, by name. A mod reads only the collections its manifest lists under permissions.read. */
  export type Collection =
    | "sessions" | "tasks" | "plans" | "docs" | "projects" | "initiatives" | "commits" | "prs"
    | "triggers" | "decisions" | "pages" | "workflows" | "comments" | "chat" | "labels" | "objects";

  /**
   * A row as the store holds it. The fields most views need, per collection
   * (rows carry more; log one to see everything):
   *   sessions  _id, title, state ("working" | "needs_input" | "done" | "dormant" | "idle"), project, project_path,
   *             git_branch, agent_type, model, message_count, updated_at, started_at, idle_summary,
   *             inbox: the section of the person's inbox it sits in ("needs_input", "done", "dormant", "working",
   *               "questions", "pinned", "new"), or null when their inbox does not show it (subagents, workers,
   *               killed, stashed, filed, other people's): { where: { inbox: "needs_input" } } is "waiting on me",
   *             mine: whether the person started it, waiting_since: when it came to rest (null while working)
   *   tasks     _id, short_id ("ct-12"), title, description, status, priority, assignee (when set: a user id, as
   *             $.me().id, or "agent:<name>"), plan, task_type, triage_status, updated_at, created_at, closed_at
   *   plans     _id, short_id ("pl-8"), title, status, session_ids, updated_at
   *   docs      _id, title, doc_type, author_name, project_path, updated_at
   *   prs       _id, repository, number, title, state, draft, author_github_username, checks_state, head_ref,
   *             additions, deletions, linked_session_ids, updated_at
   *   triggers  _id, short_id ("tr-4"), title, prompt, status, schedule_type, run_at, run_count, agent_type
   *   objects   _id, short_id ("bug-14"), prefix, number, title, status, fields, body, user_id, client_key,
   *             created_at, updated_at. Archived objects are not listed. A just-created object carries
   *             short_id "<prefix>-…" until the server numbers it; find it by its client_key.
   * Times are milliseconds since the epoch.
   */
  export type Row = Record<string, any> & { _id: string };

  /**
   * A query over one collection, answered from the local store (instant, offline).
   * `where` matches a field exactly, or with an operator object.
   */
  export type Query = {
    /** A key may be a dotted path into the row: { "fields.severity": "p0" }. */
    where?: Record<string, unknown | { in: unknown[] } | { ne: unknown } | { gt: number } | { lt: number } | { contains: string } | { exists: boolean }>;
    /** A field to sort by. */
    sort?: string;
    order?: "asc" | "desc";
    limit?: number;
    /** Return only these fields (plus _id): keeps big rows cheap to send. */
    fields?: string[];
    /** Free text matched against title, name, message and description. */
    search?: string;
  };

  export interface Api {
    /** Codecast's data, from the local store. A render that reads a collection re-renders when it changes. */
    data: {
      list(collection: Collection, query?: Query): Promise<Row[]>;
      get(collection: Collection, id: string): Promise<Row | null>;
      count(collection: Collection, query?: Query): Promise<number>;
    };
    ui: {
      toast(text: string, opts?: { kind?: "info" | "success" | "error" }): Promise<void>;
      /** Go to an in-app path, e.g. "/tasks" or "/conversation/<id>". */
      navigate(path: string): Promise<void>;
      /** Open one of this mod's panes; `props` reach its render as e.props. */
      open(pane: string, props?: Record<string, unknown>): Promise<void>;
      /** Draw this surface again (or every surface of the mod when given "*"). */
      invalidate(key?: string): void;
      copy(text: string): Promise<void>;
    };
    /** The mod's own values for this person on this device, kept across reloads and new versions. A write redraws the mod's surfaces. To share a value across machines, publish it from the local half. */
    state: {
      get<T = unknown>(key: string): Promise<T | undefined>;
      set(key: string, value: unknown): Promise<void>;
    };
    /** Needs permissions.write "tasks". */
    tasks: {
      create(task: { title: string; description?: string; priority?: "low" | "medium" | "high" | "urgent"; status?: "backlog" | "open" | "in_progress" | "in_review" | "done"; labels?: string[] }): Promise<{ id: string }>;
      update(id: string, patch: { title?: string; description?: string; priority?: string; status?: string }): Promise<void>;
    };
    /** Needs permissions.write "sessions". */
    sessions: {
      /** Send a message to a session, as you. */
      send(id: string, text: string): Promise<void>;
      open(id: string): Promise<void>;
    };
    /**
     * Objects of the kinds this mod declares under "objects" (needs permissions.write "objects").
     * Read them with $.data.list("objects", { where: { prefix: "bug" } }).
     */
    objects: {
      /**
       * The object appears at once (an optimistic row); the server numbers it a moment later.
       * The answer's client_key finds it: $.data.list("objects", { where: { client_key } }).
       */
      create(obj: { prefix: string; title: string; status?: string; fields?: Record<string, unknown>; body?: string }): Promise<{ client_key: string }>;
      /** By short id ("bug-14") or _id. `fields` merges into the object's fields. */
      update(id: string, patch: { title?: string; status?: string; fields?: Record<string, unknown>; body?: string }): Promise<void>;
      archive(id: string): Promise<void>;
    };
    /**
     * Color themes: codecast's own and every one the person's mods declare, keyed "<mod>/<theme id>"
     * (codecast's own are "codecast/<id>"). apply and preview run only from the person's press (a
     * button's onPress, a command), never from a render or an event hook.
     */
    theme: {
      list(): Promise<{ key: string; title: string; mod: string | null; backdrop: boolean; current: boolean }[]>;
      /** The key of the theme the person chose. */
      current(): Promise<string>;
      /** Make it the person's theme (null: codecast's default). */
      apply(key: string | null): Promise<void>;
      /** Show it in this window for `ms` (8s by default, 60s at most) without choosing it; null ends a preview. */
      preview(key: string | null, opts?: { ms?: number }): Promise<void>;
    };
    /** Needs permissions.write "docs". */
    docs: {
      create(doc: { title: string; content: string }): Promise<{ id: string }>;
    };
    /**
     * The mod's local half (manifest "local"), running on each of your machines where it is on.
     * get() reads a value it published with $.publish, and a surface that reads one redraws when it
     * changes. call() runs one of its on("local.call", { method }) hooks and resolves with the answer.
     */
    local: {
      get<T = unknown>(key: string): Promise<T | null>;
      /** Which machine published the value, and when. */
      meta(key: string): Promise<{ value: unknown; device: string | null; at: number } | null>;
      call<T = unknown>(method: string, args?: unknown): Promise<T>;
    };
    /**
     * Fetch from an origin listed under permissions.fetch. Runs in the sandbox, so the server must allow CORS.
     * Naming one of the manifest's `secrets` sends the request from codecast's server instead, with that key
     * attached; it goes only to the secret's origins, and no browser or code of yours ever sees the key.
     */
    http: {
      fetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; secret?: string }): Promise<{ ok: boolean; status: number; headers: Record<string, string>; text: string; json: any }>;
    };
    /**
     * A connected product's readers (`cast connector readers <source>` lists them), called as the
     * person viewing the mod, for the sources permissions.connectors names. Codecast signs the request,
     * so there is no key to hold. Resolves with the reader's answer and throws when it fails.
     */
    connector: {
      read<T = any>(source: string, reader: string, args?: Record<string, unknown>): Promise<T>;
    };
    me(): Promise<{ id: string; name?: string; email?: string } | null>;
    readonly manifest: Manifest;
    readonly context: Context;
    /** The surface this dispatch draws, e.g. "pane:main". */
    readonly key?: string;
  }

  export type ThemePalette = Partial<Record<
    | "bg" | "bg-alt" | "card" | "border" | "text" | "text-muted" | "text-dim" | "link"
    | "red" | "orange" | "amber" | "yellow" | "green" | "cyan" | "blue" | "violet" | "magenta"
    | "font-ui" | "font-mono",
    string
  >>;

  export type Manifest = {
    name: string; title?: string; description?: string; version?: string; icon?: string; main?: string;
    permissions?: {
      read?: Collection[] | "*";
      write?: ("tasks" | "sessions" | "docs" | "clipboard" | "objects")[] | "*";
      fetch?: string[] | "*";
      /** Connected products (by source name, like "union") whose readers $.connector.read may call. */
      connectors?: string[];
    };
    /**
     * Keys the mod's requests need. You set each value on the Mods page (or `cast mod secret set`); codecast
     * stores it encrypted and attaches it to a $.http.fetch naming it, only toward `origins` (which
     * permissions.fetch must list). Sent as `Authorization: Bearer <value>`, or raw in `header` when named.
     */
    secrets?: { name: string; description?: string; origins: string[]; header?: string }[];
    panes?: { id: string; title: string; icon?: string; description?: string }[];
    commands?: { id: string; title: string; keywords?: string; icon?: string }[];
    fences?: { lang: string; description?: string }[];
    sidebar?: { id: string; title: string }[];
    /** What agents should know to use this mod well: its objects, its fences, when to reach for them. Write it in AGENTS.md beside the manifest; every session the mod applies to starts with it, and `cast mod guide` prints it. */
    agents?: string;
    /**
     * Color themes the person can pick in Settings > Appearance (or that $.theme.apply sets). Data, not
     * CSS: a hex value per token for light and/or dark; a token left out keeps codecast's own. Accents
     * also recolor every Tailwind scale of their hue, and bg/text the grays.
     *
     * `backdrop` puts a live scene behind the whole app, drawn by on("theme.backdrop", { theme: id }).
     * The window's background turns see-through: `tint` (0 to 1, default 0.15) is how much of `bg`
     * covers the scene, and `glass` (px, 0 to 40) blurs what shows through panels. Keep `bg` and `text`
     * opaque and readable against each other, and give `bg-alt` and `card` an alpha (#rrggbbaa) so the
     * scene shows through panels.
     */
    themes?: { id: string; title: string; light?: ThemePalette; dark?: ThemePalette; backdrop?: { tint?: number; glass?: number } }[];
    /** The local half: a module the daemon runs on each of your machines (cast mod revoke stops it on one). */
    local?: { main: string; description?: string };
    /**
     * New kinds of first-class objects. Each gets `<prefix>-<n>` short ids that render as live pills
     * everywhere, a list page (/objects/<prefix>), a page per object (/o/<prefix>-<n>), and
     * `cast obj <prefix> ...` verbs for agents. Draw the top of an object's page with
     * on("ui.render", { object: "<prefix>" }, ...). Every field shows on the object's page and to agents.
     */
    objects?: {
      prefix: string;
      title: string;
      plural?: string;
      icon?: string;
      /** In order: the first is where a new object starts, the last means done. */
      statuses?: string[];
      fields?: Record<string, { type: "text" | "markdown" | "number" | "enum" | "person" | "ref" | "date" | "bool" | "url"; label?: string; options?: string[] }>;
      /**
       * The rows live in another system: ids are `<prefix>-<first 8 hex of its uuid>` (or the whole
       * uuid), nothing is stored, and any id written anywhere draws live from your
       * on("object.resolve", { object: "<prefix>" }, ...) hook. No creating, no tracking.
       */
      external?: boolean;
      /** An external kind's id shape: "uuid" (default) or "slug", `<prefix>-<lowercase words joined by hyphens>`. A slug your hook answers null for stays prose. */
      ids?: "uuid" | "slug";
    }[];
  };

  // ---------------------------------------------------------------- elements

  /** What a render returns. Codecast draws it with its own components, themed. */
  export type Node = Element | string | number | null | undefined | false | Node[];
  export type Element = { t: string; p?: Record<string, unknown>; c?: Node[] };

  type Children = { children?: any };
  /** Theme tokens: an accent name maps to codecast's palette. */
  export type Tone = "default" | "muted" | "dim" | "blue" | "green" | "yellow" | "red" | "magenta" | "cyan" | "orange" | "violet";
  type Space = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 8 | 10 | 12;
  /**
   * Your own styling, for what the props do not cover: one edge's border, a radius, letter spacing, uppercase,
   * opacity, min and max sizes, and the rest of the box and type properties. Colours come from the theme: a
   * --sol-* variable ("var(--sol-blue)"), a color-mix of them, transparent or currentColor. A declaration that
   * uses anything else (a hex, rgb(), a named colour, url()) is dropped, so the mod follows every theme.
   */
  type Style = Record<string, string | number>;
  type Layout = Children & {
    gap?: Space; pad?: Space; padX?: Space; padY?: Space; align?: "start" | "center" | "end" | "stretch" | "baseline";
    justify?: "start" | "center" | "end" | "between" | "around"; wrap?: boolean; grow?: boolean; width?: number | string;
    height?: number | string; maxWidth?: number | string; scroll?: boolean; border?: boolean; rounded?: boolean;
    bg?: "card" | "alt" | "none" | Tone; tone?: Tone; onPress?: () => unknown; tip?: string; style?: Style;
  };

  export const Box: (p: Layout & { direction?: "row" | "column" }) => Element;
  export const Row: (p: Layout) => Element;
  export const Column: (p: Layout) => Element;
  /** Without `columns`, as many columns of at least `min` px (180) as fit, stretched to fill the row. */
  export const Grid: (p: Layout & { columns?: number | string; min?: number }) => Element;
  /**
   * A quiet panel (the alternate surface and a hairline, like a cast-canvas block); `bg` and `tone` change it.
   * Returned as the whole of a fence, it is the block itself: its title and actions sit in the block's header.
   */
  export const Card: (p: Layout & { title?: string; subtitle?: string; actions?: Node }) => Element;
  /** `grow` takes the free space in a Row (as on layouts). */
  export const Text: (p: Children & { tone?: Tone; size?: "xs" | "sm" | "md" | "lg" | "xl" | "2xl"; weight?: "normal" | "medium" | "semibold" | "bold"; mono?: boolean; italic?: boolean; truncate?: boolean; lines?: number; align?: "left" | "center" | "right"; grow?: boolean; tip?: string; style?: Style }) => Element;
  export const Heading: (p: Children & { level?: 1 | 2 | 3; tone?: Tone; style?: Style }) => Element;
  /** Quiet (a hairline) by default; "ghost" drops the hairline; only "primary" and "danger" fill. */
  export const Button: (p: Children & { label?: string; onPress?: () => unknown; variant?: "primary" | "secondary" | "ghost" | "danger"; size?: "sm" | "md"; icon?: string; disabled?: boolean; tip?: string }) => Element;
  export const Input: (p: { value?: string; placeholder?: string; onChange?: (value: string) => unknown; onSubmit?: (value: string) => unknown; autoFocus?: boolean; mono?: boolean; width?: number | string }) => Element;
  export const TextArea: (p: { value?: string; placeholder?: string; rows?: number; onChange?: (value: string) => unknown; onSubmit?: (value: string) => unknown }) => Element;
  export const Select: (p: { value?: string; options: (string | { value: string; label: string })[]; onChange?: (value: string) => unknown; placeholder?: string }) => Element;
  export const Toggle: (p: { value?: boolean; label?: string; onChange?: (value: boolean) => unknown }) => Element;
  /** Columns name fields of each row; a column's `render` key names how to draw the cell. */
  export const Table: (p: {
    rows: Record<string, unknown>[];
    columns: { key: string; label?: string; width?: number | string; align?: "left" | "right" | "center"; as?: "text" | "ref" | "time" | "badge" | "number" | "mono" | "markdown" }[];
    onRowPress?: (row: Record<string, unknown>) => unknown; empty?: string; dense?: boolean; sortable?: boolean; maxHeight?: number;
  }) => Element;
  export const Tabs: (p: Children & { value?: string; onChange?: (value: string) => unknown }) => Element;
  export const Tab: (p: Children & { id: string; label: string; count?: number }) => Element;
  export const Badge: (p: Children & { tone?: Tone; dot?: boolean }) => Element;
  /** A live codecast reference: "ct-123", "pl-8", "tr-4", "bug-14", a session id, "owner/repo#12". Draws as the same pill messages use, titled with the object's own title; `label` shows only until the object resolves. */
  export const Ref: (p: { id: string; label?: string }) => Element;
  /** An Observable Plot spec, as cast-canvas charts take: { marks: [{ type: "barY", data, x, y }], y: { grid: true } }. */
  export const Chart: (p: { spec: Record<string, unknown>; height?: number }) => Element;
  /** Markdown drawn the way messages are: short ids become live pills. */
  export const Markdown: (p: { text: string; size?: "sm" | "md" }) => Element;
  /**
   * Your own HTML and SVG, sanitized and themed like a cast-canvas block (no scripts; style it with --sol-*
   * variables). Interactive through names: an element with data-press="save" calls on.save with its other
   * data-* values; an input or select with data-change="pick" calls on.pick with { value, ...data }.
   */
  export const Canvas: (p: { html: string; height?: number; on?: Record<string, (data: Record<string, string>) => unknown> }) => Element;
  export const Code: (p: { code: string; lang?: string; wrap?: boolean; maxHeight?: number }) => Element;
  export const Progress: (p: { value: number; max?: number; tone?: Tone; label?: string }) => Element;
  export const Divider: (p: { label?: string }) => Element;
  export const Spacer: (p: { size?: Space }) => Element;
  /** A lucide icon by name, e.g. "bug", "git-pull-request", "sparkles". */
  export const Icon: (p: { name: string; size?: number; tone?: Tone }) => Element;
  export const Link: (p: Children & { href: string; tone?: Tone }) => Element;
  /** Loads by itself from codecast's storage, a data: address, or an origin under permissions.fetch; from anywhere else it waits for a click. */
  export const Image: (p: { src: string; alt?: string; width?: number | string; height?: number | string; rounded?: boolean }) => Element;
  export const Kbd: (p: { keys: string }) => Element;
  export const Stat: (p: { label: string; value: string | number; delta?: string; tone?: Tone; hint?: string }) => Element;
  export const Empty: (p: { title: string; hint?: string; icon?: string }) => Element;
  export const List: (p: Children & { dense?: boolean; divided?: boolean }) => Element;
  export const Item: (p: Children & { title?: string; subtitle?: string; icon?: string; trailing?: Node; onPress?: () => unknown; tone?: Tone }) => Element;
  /** A time, relative ("3m ago") by default. Takes ms since the epoch or an ISO string. */
  export const Time: (p: { at: number | string; format?: "relative" | "time" | "date" | "datetime" }) => Element;
  /** `src` draws from the origins an Image loads from by itself; otherwise the initials show. */
  export const Avatar: (p: { name?: string; src?: string; size?: number }) => Element;
  export const Sparkline: (p: { values: number[]; tone?: Tone; height?: number; width?: number }) => Element;

  /** What `<>...</>` compiles to: its children, with no element of its own. */
  export const Fragment: (p: Children) => Element;
  export function h(type: any, props: any, ...children: any[]): any;
}

// The local half: `import { type LocalRegister } from "codecast-mod/local"`.
// It runs in the codecast daemon on your machine with that machine's access
// (node:fs, processes, network), on each of your machines where it is on.
declare module "codecast-mod/local" {
  export type RunResult = { code: number; stdout: string; stderr: string };
  export interface LocalApi {
    /** Publish a value the mod's UI reads with $.local.get(key) and redraws on. Coalesced to one write a second per key. */
    publish(key: string, value: unknown): void;
    objects: {
      create(obj: { prefix: string; title: string; status?: string; fields?: Record<string, unknown>; body?: string }): Promise<{ short_id: string }>;
      update(shortId: string, patch: { title?: string; status?: string; fields?: Record<string, unknown>; body?: string }): Promise<void>;
    };
    /** Run a cast command, e.g. $.cast(["task", "ls", "--json"]). */
    cast(argv: string[], opts?: { cwd?: string; timeoutMs?: number }): Promise<RunResult>;
    /** Run a command line in a login shell. */
    sh(command: string, opts?: { cwd?: string; timeoutMs?: number }): Promise<RunResult>;
    every(ms: number, fn: () => unknown): () => void;
    after(ms: number, fn: () => unknown): () => void;
    readonly device: string;
    readonly manifest: any;
  }
  /** Who made a local call. */
  export interface LocalCaller {
    id: string;
    name?: string;
    email?: string;
    /** True when the mod's author made the call. */
    is_author: boolean;
  }
  export type LocalHook<E> = ($: LocalApi, e: Readonly<E>) => unknown;
  export interface LocalOn {
    /** Once, when the daemon starts this half. Start timers here. */
    (event: "local.start", hook: LocalHook<{ device: string }>): void;
    /**
     * A call from the mod's UI ($.local.call(method, args)); the return value is the answer. `caller` is who
     * made it: once the mod is shared, any member of its team can call, and the hook runs on your machine,
     * so check `caller.is_author` (or the caller's id) before doing anything only you should be able to ask for.
     */
    (event: "local.call", matcher: { method: string }, hook: LocalHook<{ method: string; args: any; caller?: LocalCaller }>): void;
    /**
     * Any of your sessions, on any agent and machine, changing who acts next: "working", "needs_input",
     * "done", "dormant", "idle". Runs always, with no window open. Match on to/from to narrow it.
     */
    (event: "session.state", hook: LocalHook<{ id: string; from: string | null; to: string; title?: string }>): void;
    (event: "session.state", matcher: { to?: string; from?: string }, hook: LocalHook<{ id: string; from: string | null; to: string; title?: string }>): void;
  }
  export type LocalRegister = (on: LocalOn) => void | Promise<void>;
}

declare namespace JSX {
  type Element = any;
  interface IntrinsicElements { [name: string]: any }
  interface ElementChildrenAttribute { children: {} }
  /** `key` keeps a list's rows apart across redraws, as in React. */
  interface IntrinsicAttributes { key?: string | number }
}
