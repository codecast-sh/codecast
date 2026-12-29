// convex/react stand-in for the tracker-fields preview: nothing talks to a backend, so every hook answers "not loaded".
export * from "./convexReact";
export const useConvexAuth = () => ({ isLoading: false, isAuthenticated: false });
export const useQuery = () => undefined;
export const useConvex = () => ({});
export const useMutation = () => async () => undefined;
export const useAction = () => async () => undefined;
export const ConvexProviderWithAuth = ({ children }: { children?: unknown }) => children as any;
export const ConvexProvider = ConvexProviderWithAuth;
export const ConvexReactClient = class {};
export const useQueries: any = () => undefined;
