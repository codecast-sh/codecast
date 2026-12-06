import { Link as RRLink, useLocation, useNavigate } from "react-router";
import { forwardRef, useCallback, useEffect, useState, type AnchorHTMLAttributes, type CSSProperties, type ReactNode } from "react";
import { interceptSettingsNav, shouldUseTabRouting, tabNavigate } from "./tabRouting";
import { divertNavigation } from "@/lib/openIntent";

interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> {
  href: string;
  children?: ReactNode;
  prefetch?: boolean;
  replace?: boolean;
  scroll?: boolean;
}

const Link = forwardRef<HTMLAnchorElement, LinkProps>(
  ({ href, prefetch, replace, scroll, onClick, style, ...props }, ref) => {
    const navigate = useNavigate();
    // React Router navigates inside a transition, so while a lazy route's code
    // loads the old screen stays up and the route fallback never shows (ct-106252).
    // The link marks itself pending from the click until the location moves,
    // so the click visibly registered.
    const locationKey = useLocation().key;
    const [pending, setPending] = useState(false);
    useEffect(() => setPending(false), [locationKey]);
    const handleClick = useCallback((e: React.MouseEvent<HTMLAnchorElement>) => {
      if (onClick) onClick(e);
      if (e.defaultPrevented) return;
      // Modified clicks (cmd/ctrl/middle…) are the browser's: let RRLink fall
      // through to default new-tab handling instead of intercepting.
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      // A path another desktop window owns (the Chat or Work window, or the
      // main window from inside one) is handed to the shell; nothing moves here.
      if (divertNavigation(href)) {
        e.preventDefault();
        return;
      }
      // Settings sections open as a modal over the current view, not a route.
      const settings = interceptSettingsNav(href);
      if (settings) {
        e.preventDefault();
        if (settings.carryUrl) navigate(settings.carryUrl, { replace: true });
        return;
      }
      // When tabs are active and we're inside the dashboard shell, navigate within
      // the active tab instead of via React Router. A link click pushes a history
      // entry (back/forward traversable) unless the caller asked to replace.
      if (shouldUseTabRouting(href)) {
        e.preventDefault();
        tabNavigate(href, replace ? "replace" : "push");
        return;
      }
      if (!props.target || props.target === "_self") setPending(true);
    }, [href, onClick, replace, navigate, props.target]);

    if (href.startsWith("http") || href.startsWith("mailto:") || href.startsWith("#")) {
      return <a href={href} ref={ref} onClick={onClick} style={style} {...props} />;
    }
    return (
      <RRLink
        to={href}
        replace={replace}
        ref={ref}
        onClick={handleClick}
        aria-busy={pending || undefined}
        data-pending={pending || undefined}
        style={pending ? { ...style, ...PENDING_STYLE } : style}
        {...props}
      />
    );
  }
);

// The dim waits 120ms, so a route whose code is already loaded never flickers.
const PENDING_STYLE: CSSProperties = { cursor: "progress", opacity: 0.55, transition: "opacity 150ms ease 120ms" };

Link.displayName = "Link";

export default Link;
