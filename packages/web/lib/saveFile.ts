// Saves a file from its address under a name of our choosing. The address can be on another origin, where the
// `download` attribute is ignored and the file would save under its storage id, so the bytes are fetched and
// saved from a blob URL. An answer that is not the file (a refusal, an expired address) is never saved.

/** The address to save from, or a way to get a current one at the moment of the press (an address that carries a capability expires). */
export type SaveSource = string | (() => string | null | Promise<string | null>);

/** `name` may depend on what came back, for an address that does not say what kind of file it holds. */
export async function saveFromUrl(source: SaveSource, name: string | ((blob: Blob) => string)): Promise<"saved" | "opened" | "failed"> {
  let href: string | null = null;
  try {
    href = typeof source === "function" ? await source() : source;
    if (!href) return "failed";
    const response = await fetch(href);
    if (!response.ok) return "failed";
    const blob = await response.blob();
    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = blobUrl;
    link.download = typeof name === "function" ? name(blob) : name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000);
    return "saved";
  } catch {
    if (!href) return "failed";
    // The bytes could not be fetched from here (another origin may refuse): the plain address at least opens the file.
    window.open(href, "_blank", "noopener");
    return "opened";
  }
}

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|avif|svg|bmp|heic|tiff?)$/i;

/** What a picture saves as: the file name its address ends in, else "image" with the extension of its bytes. */
export function imageFileName(address: string | undefined, type: string): string {
  if (address && /^https?:/i.test(address)) {
    try {
      const last = decodeURIComponent(new URL(address).pathname.split("/").pop() ?? "");
      if (IMAGE_FILE.test(last)) return last;
    } catch { /* not an address a name can be read from */ }
  }
  const sub = /^image\/([a-z0-9]+)/i.exec(type)?.[1].toLowerCase();
  return `image.${!sub ? "png" : sub === "jpeg" ? "jpg" : sub}`;
}
