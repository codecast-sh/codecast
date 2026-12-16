/**
 * SSR entry for build-time prerendering of the marketing routes.
 *
 * scripts/prerender.mjs builds this file with `vite build --ssr` and calls
 * render(path) for every entry in lib/seoRoutes.ts, writing the resulting
 * HTML into dist/prerender/. The server (server/bot-meta.ts) serves those
 * snapshots to crawlers — search engines and LLM crawlers don't reliably
 * execute the SPA's JavaScript, so this is the only HTML they ever read.
 *
 * The pages are imported statically (no React.lazy): renderToString cannot
 * wait for lazy chunks, and bundle size is irrelevant for a build-time-only
 * artifact. The route table must mirror the marketing section of App.tsx —
 * the parity test in lib/__tests__/seoRoutes.test.ts guards the route LIST;
 * this file just maps each path to the same component modules.
 */
import { useCallback, useMemo } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter, Routes, Route } from "react-router";
import { ConvexProviderWithAuth, ConvexReactClient } from "convex/react";
import { ConvexAuthProvider } from "@convex-dev/auth/react";
import { MarketingLayout } from "./layouts/MarketingLayout";
import { CONVEX_URL } from "@/lib/localAuth";

import Landing from "@/app/(marketing)/page";
import About from "@/app/(marketing)/about/page";
import Features from "@/app/(marketing)/features/page";
import Documentation from "@/app/(marketing)/documentation/page";
import DocumentationGuide from "@/app/(marketing)/documentation/guides/GuidePage";
import Privacy from "@/app/(marketing)/privacy/page";
import Security from "@/app/(marketing)/security/page";
import Support from "@/app/(marketing)/support/page";
import Terms from "@/app/(marketing)/terms/page";
import Changelog from "@/app/(marketing)/changelog/page";
import Pricing from "@/app/(marketing)/pricing/page";
import Download from "@/app/(marketing)/download/page";
import BlogIndex from "@/app/(marketing)/blog/page";
import BlogPost from "@/app/(marketing)/blog/PostPage";
import BlogFieldManual from "@/app/(marketing)/blog/field-manual/page";
import BlogFieldManualChapter from "@/app/(marketing)/blog/field-manual/ChapterPage";
import CompareIndex from "@/app/(marketing)/compare/page";
import Compare from "@/app/(marketing)/compare/ComparePage";
import FeatureDeepDive from "@/app/(marketing)/features/FeatureDeepDivePage";
import AgentSetup from "@/app/(marketing)/setup/SetupPage";

export { SEO_ROUTES, SITE_URL, seoFor, cardHeading, cardImagePath } from "@/lib/seoRoutes";
export { buildHead, stripShellMeta, escapeHtml } from "@/lib/seoHead";
export { buildBlogFeed, BLOG_FEED_PATH } from "@/lib/blogFeed";
export { CODECAST_MONO_MARK } from "@codecast/shared/render/codecastMark";

// One client for all renders. A page that reads a query during renderToString
// opens the client's socket, so the prerender closes it when it is done
// (closePrerenderClient); an open socket would keep the build from exiting.
const convex = new ConvexReactClient(CONVEX_URL);

export function closePrerenderClient(): Promise<void> {
  return convex.close();
}

/**
 * A crawler is a settled, logged-out visitor. Without this override,
 * useConvexAuth() reports isLoading=true for the entire synchronous render
 * (auth state only settles in effects, which never run in renderToString), so
 * pages that gate on it — the landing page — would prerender their loading
 * branch instead of their content. Nested INSIDE ConvexAuthProvider so it wins
 * the context for useConvexAuth consumers, while useAuthToken (useLocalAuth)
 * still resolves against the outer provider (to its initial null).
 */
function useSettledLoggedOutAuth() {
  const fetchAccessToken = useCallback(async () => null, []);
  return useMemo(
    () => ({ isLoading: false, isAuthenticated: false, fetchAccessToken }),
    [fetchAccessToken],
  );
}

export function render(path: string): string {
  return renderToString(
    <ConvexAuthProvider client={convex}>
      <ConvexProviderWithAuth client={convex} useAuth={useSettledLoggedOutAuth}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<MarketingLayout />}>
            <Route index element={<Landing />} />
            <Route path="about" element={<About />} />
            <Route path="features" element={<Features />} />
            <Route path="features/:slug" element={<FeatureDeepDive />} />
            <Route path="documentation" element={<Documentation />} />
            <Route path="documentation/:slug" element={<DocumentationGuide />} />
            <Route path="privacy" element={<Privacy />} />
            <Route path="security" element={<Security />} />
            <Route path="support" element={<Support />} />
            <Route path="terms" element={<Terms />} />
            <Route path="changelog" element={<Changelog />} />
            <Route path="pricing" element={<Pricing />} />
            <Route path="download" element={<Download />} />
            <Route path="blog" element={<BlogIndex />} />
            <Route path="blog/field-manual" element={<BlogFieldManual />} />
            <Route path="blog/field-manual/:chapter" element={<BlogFieldManualChapter />} />
            <Route path="blog/:slug" element={<BlogPost />} />
            <Route path="compare" element={<CompareIndex />} />
            <Route path="compare/:slug" element={<Compare />} />
            <Route path="setup/:tool" element={<AgentSetup />} />
          </Route>
        </Routes>
      </MemoryRouter>
      </ConvexProviderWithAuth>
    </ConvexAuthProvider>,
  );
}
