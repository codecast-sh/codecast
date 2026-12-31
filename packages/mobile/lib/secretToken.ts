// A token that is a link's only secret (web components/ShareControl mints the same shape with crypto.randomUUID). The
// phone's engine has no secure random source and lib/polyfills' randomUUID is not one, so this asks the system, through
// the function Expo's own core exposes in every binary. Null where that is missing: then nothing may be made public here.
const native = () => (globalThis as { expo?: { uuidv4?: () => string } }).expo?.uuidv4;

export const canMakeSecret = (): boolean => typeof native() === 'function';
export const secretToken = (): string | null => native()?.().toLowerCase() ?? null;
