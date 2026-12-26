// Closed pictures in markup React does not own: a canvas's shadow root and the
// doc editor. Each closed <img> loses its address, which opens nothing by
// itself, and gets the picture once it is near the screen, or the grey box.
import { tActive } from "@codecast/shared/i18n";
import { closedPictureOf, holdClosedPicture, peekClosedPicture } from "./closedPictures";

const BOX = "display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;max-width:100%;min-height:96px;padding:16px;border:1px solid var(--sol-border);border-radius:8px;background:var(--sol-bg-alt);color:var(--sol-text-muted);font-size:12px;text-align:center";

/** Fill in every closed picture under `root`. Returns the release for when the markup goes. */
export function hydrateClosedPictures(root: ParentNode, server: string, jwt: string | null): () => void {
  const releases: Array<() => void> = [];
  for (const img of root.querySelectorAll<HTMLImageElement>("img[src]")) {
    const token = closedPictureOf(img.getAttribute("src"));
    if (!token) continue;
    img.removeAttribute("src");
    const draw = () => {
      const picture = peekClosedPicture(token, jwt);
      if (picture.state === "ready") { img.src = picture.url; return; }
      if (picture.state === "loading") return;
      const box = document.createElement("span");
      box.setAttribute("data-closed-picture", picture.state);
      box.setAttribute("style", BOX);
      box.textContent = picture.state === "failed" ? tActive("This picture could not be loaded") : tActive("This picture is only for people in its workspace");
      img.replaceWith(box);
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
