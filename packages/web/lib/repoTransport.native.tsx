// The phone's twin of repoTransport.tsx: Metro resolves `.native` first, so the bundle never parses the web file's
// `import.meta` (through convexUrl), which Hermes cannot. A reader on the phone is always signed in, so a repository is
// read through Convex and there is no public read to make.
export type RepoTransportMode = "convex" | "public";
export type PublicRead<T> = { data: T | undefined; missing: boolean; pending: boolean; ready: boolean; error: Error | undefined };

export const useRepoTransport = (): RepoTransportMode => "convex";
export const publicRepoUrl = (_repository: string | undefined, _kind: string, _params: Record<string, unknown> | null): string | null => null;
export const usePublicRepoRead = <T,>(_url: string | null): PublicRead<T> => ({ data: undefined, missing: false, pending: false, ready: false, error: undefined });
