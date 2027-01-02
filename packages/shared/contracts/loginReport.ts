/**
 * What a person's computer says about the logins it sends to their other machines: the ones about to be removed there
 * because they are gone here, and the ones a machine refused because another of the person's computers is on record for
 * them. The daemon writes it onto its own device row (devices.login_report); the machines page and the phone read both
 * notices from it. It names kinds of login, machines and times only: nothing about an account and nothing out of a file.
 */

/** A login gone from this computer. It is removed from `machines` at `at`, or before that when the person says so. */
export interface LeavingLogin {
  /** The kind: a login's name as `cast hosts logins` has it, `provider-keys`, or the name of a settings.json key. */
  login: string;
  /** When it was first missing here. An answer names it, so an answer means nothing once the login was back. */
  since: number;
  at: number;
  /** Device ids of the machines that still have it and lose it. */
  machines: string[];
  /** Machines that lose it and never reported a device id. */
  unnamed?: number;
  /** Device ids of the machines that keep it (kept for their records or for CI, shared, or not known to be free). */
  stays?: string[];
  /** The wait is over or the person said so: it goes from each machine as that one is reached. */
  removing?: boolean;
}

/** `machine` did not take this computer's login: `on_record` is the device id of the computer whose login is there. */
export interface RefusedLogin {
  login: string;
  machine: string;
  on_record: string;
  at: number;
}

export interface LoginReport {
  leaving: LeavingLogin[];
  refused: RefusedLogin[];
}

export const LOGIN_ANSWERS = ["remove", "keep"] as const;
export type LoginAnswerSays = (typeof LOGIN_ANSWERS)[number];

/** The person's press on a leaving login. It waits on the computer's row until its daemon has carried it out. */
export interface LoginAnswer {
  login: string;
  since: number;
  says: LoginAnswerSays;
  at: number;
}

export const PROVIDER_KEYS_LOGIN = "provider-keys";

const LOGIN_LABELS: Record<string, string> = {
  codex: "Codex", grok: "Grok", gemini: "Gemini", antigravity: "Antigravity", opencode: "OpenCode", pi: "Pi",
  gh: "GitHub CLI", cloudflare: "Cloudflare", wrangler: "Wrangler", convex: "Convex", aws: "AWS", gcloud: "Google Cloud", railway: "Railway", fly: "Fly",
  vercel: "Vercel", netlify: "Netlify", supabase: "Supabase", stripe: "Stripe", expo: "Expo", kube: "Kubernetes", npm: "npm",
  netrc: "netrc", pgpass: "Postgres passwords", "git-credentials": "Git credentials",
};

/** The login as a person knows it. A settings.json key goes by its own name. */
export const loginLabel = (login: string): string => (login === PROVIDER_KEYS_LOGIN ? "Provider keys" : LOGIN_LABELS[login] ?? login);
