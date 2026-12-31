// Closed pictures in markup React does not own: a canvas's shadow root. Each closed <img> loses its address, which opens nothing by
// itself, and gets the picture once it is near the screen, or the grey box.
import { tActive } from "@codecast/shared/i18n";
import { closedPictureOf, holdClosedPicture, peekClosedPicture, retryClosedPicture, signInHref, type ClosedPicture } from "./closedPictures";

const BOX = "display:inline-flex;flex-direction:column;gap:6px;align-items:center;justify-content:center;box-sizing:border-box;max-width:100%;min-height:96px;padding:16px;border:1px solid var(--sol-border);border-radius:8px;background:var(--sol-bg-alt);color:var(--sol-text-muted);font-size:12px;text-align:center";

const ACTION = "all:unset;cursor:pointer;color:var(--sol-blue)";

/** The box messages show (components/ClosedPicture.tsx), with the same words and the same way on. */
function boxFor(picture: ClosedPicture, onRetry: () => void): HTMLElement {
  const box = document.createElement("span");
  box.setAttribute("data-closed-picture", picture.state);
  box.setAttribute("style", BOX);
  const words = document.createElement("span");
  words.textContent = picture.state === "failed" ? tActive("This picture could not be loaded") : tActive("This picture is only for people in its workspace");
  box.append(words);
  if (picture.state === "signed-out") {
    const link = document.createElement("a");
    link.href = signInHref();
    link.textContent = tActive("Sign in");
    link.setAttribute("style", ACTION);
    box.append(link);
  } else if (picture.state === "failed") {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = tActive("Try again");
    button.setAttribute("style", ACTION);
    button.addEventListener("click", () => { button.disabled = true; onRetry(); });
    box.append(button);
  }
  return box;
}

/** Fill in every closed picture under `root`; `signIn` is usePictureSignIn's, and a new one means filling in again. Returns the release for when the markup goes. */
export function hydrateClosedPictures(root: ParentNode, { server, jwt, pending }: { server: string; jwt: string | null; pending: boolean }): () => void {
  const releases: Array<() => void> = [];
  for (const img of root.querySelectorAll<HTMLImageElement>("img[src]")) {
    const token = closedPictureOf(img.getAttribute("src"));
    if (!token) continue;
    img.removeAttribute("src");
    let shown: HTMLElement = img;
    const show = (el: HTMLElement) => { if (shown !== el) shown.replaceWith(el); shown = el; };
    const draw = () => {
      const picture = peekClosedPicture(token, jwt, pending);
      if (picture.state === "loading") return;
      if (picture.state === "ready") { img.src = picture.url; show(img); return; }
      show(boxFor(picture, () => { if (jwt) retryClosedPicture(server, token, jwt); }));
    };
    if (!jwt) { draw(); continue; }
    const start = () => { releases.push(holdClosedPicture(server, token, jwt, draw)); draw(); };
    if (typeof IntersectionObserver === "undefined") { start(); continue; }
    const observer = new IntersectionObserver((hits) => {
      if (!hits.some((h) => h.isIntersecting)) return;
      observer.disconnect();
      start();
    }, { rootMargin: "300px" });
    observer.observe(img);
    releases.push(() => observer.disconnect());
  }
  return () => { for (const release of releases.splice(0)) release(); };
}
