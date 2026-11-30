"use client";
// /pages/auth — identity relay for published-page comments.
//
// The published artifact pages are sandboxed into an opaque origin, so they
// can never read this app's auth. Instead the page's "Sign in" link lands
// here; we mint an identity token scoped to (user, artifact) and bounce back
// to the page with the token in the #i= fragment. One click when a session
// exists; via /login (which preserves return_to) when it doesn't.
//
// The app's own "open this page" links come here too, marked go=1 (pageOpenUrl):
// they sign a signed-in person in on the way, and anyone else, a reader of a
// copied link included, goes straight to the page. A failed sign-in on that
// path opens the page anyway, since the page is what was asked for.
//
// A team-gated page (regulated data) opens only with its member token, which
// ownerUnlock hands to the owner and the team's members; the relay adds it to
// the page address on the way back. This is the gate page's "Open in Codecast".

import { useConvex, useConvexAuth, useMutation } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useRef, useState } from "react";
import { useWatchEffect } from "../../../hooks/useWatchEffect";
import { useSearchParams, useRouter } from "next/navigation";
import { AppLoader } from "../../../components/AppLoader";

/** The page's address on OUR origin only: `back` contributes its query (gate
 *  tokens, deep-link params) and fragment, never its host. Redirecting to a
 *  caller-supplied host would hand the identity token to an arbitrary site. */
function pageAddress(slug: string, back: string, extra: { query?: Record<string, string>; frag?: Record<string, string> } = {}) {
  let search = new URLSearchParams();
  let hash = "";
  try {
    const b = new URL(back);
    search = b.searchParams;
    hash = b.hash;
  } catch {
    /* no usable back URL — plain landing */
  }
  for (const [k, v] of Object.entries(extra.query ?? {})) search.set(k, v);
  const frag = new URLSearchParams(hash.replace(/^#/, ""));
  for (const [k, v] of Object.entries(extra.frag ?? {})) frag.set(k, v);
  const qs = search.toString();
  const fs = frag.toString();
  return `${window.location.origin}/a/${slug}${qs ? `?${qs}` : ""}${fs ? `#${fs}` : ""}`;
}

export default function ArtifactAuthPage() {
  const { isAuthenticated, isLoading } = useConvexAuth();
  const mint = useMutation(api.artifacts.mintCommentIdentity);
  const convex = useConvex();
  const searchParams = useSearchParams();
  const router = useRouter();
  const started = useRef(false);
  const [error, setError] = useState("");

  const slug = searchParams.get("slug") || "";
  const back = searchParams.get("back") || "";
  const opening = searchParams.get("go") === "1";
  const validSlug = /^[A-Za-z0-9]{6,32}$/.test(slug);

  useWatchEffect(() => {
    if (isLoading || started.current) return;
    if (!validSlug) {
      setError("This page link is malformed.");
      return;
    }
    if (!isAuthenticated) {
      if (opening) {
        window.location.replace(pageAddress(slug, back));
        return;
      }
      // The fragment (a page's unsent drafts) comes along: it is all the page
      // keeps of them. It reaches no server on an email sign-in; an OAuth
      // sign-in carries it through the auth server's redirect and back.
      const returnPath = `/pages/auth?${searchParams.toString()}${window.location.hash}`;
      router.push(`/login?return_to=${encodeURIComponent(returnPath)}`);
      return;
    }
    started.current = true;
    const failed = (message: string) => {
      if (opening) window.location.replace(pageAddress(slug, back));
      else setError(message);
    };
    (async () => {
      try {
        const res = (await mint({ slug })) as { token?: string; error?: string };
        if (!res?.token) {
          failed(res?.error || "Could not sign you in to this page.");
          return;
        }
        const unlock = await convex.query(api.artifacts.ownerUnlock, { slug });
        const frag: Record<string, string> = { i: res.token };
        // The page's unsent drafts ride in this relay's own fragment.
        const drafts = new URLSearchParams(window.location.hash.replace(/^#/, "")).get("dr");
        if (drafts) frag.dr = drafts;
        window.location.replace(pageAddress(slug, back, { query: unlock?.m ? { m: unlock.m } : {}, frag }));
      } catch {
        failed("Could not sign you in to this page.");
      }
    })();
  }, [isAuthenticated, isLoading, slug, back, opening, validSlug, router, mint, convex]);

  return (
    <div className="min-h-screen bg-sol-bg flex items-center justify-center p-4">
      <div className="max-w-md w-full bg-sol-bg-alt/50 rounded-lg p-8 border border-sol-border">
        {error ? (
          <div className="flex flex-col items-center gap-3 text-center">
            <p className="text-sm text-sol-text">{error}</p>
            {validSlug && (
              <a href={pageAddress(slug, back)} className="text-sm text-sol-blue hover:underline">
                Open the page without signing in
              </a>
            )}
          </div>
        ) : (
          <AppLoader className="min-h-0 bg-transparent" size={32} label="Signing you in to this page..." />
        )}
      </div>
    </div>
  );
}
