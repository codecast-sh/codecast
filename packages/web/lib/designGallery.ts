// Two design cards for the render gallery: three versions of a phone page to
// pick from with the page as it is today, and one feature to ship or not with
// its wide and phone screens. The screens are drawn here, so the gallery needs
// no server, and everyone on them is invented.
import type { DesignShot } from "@codecast/shared/contracts/designCard";

export const GALLERY_DESIGNS = { versions: "gallerydecision000000003", versionsShort: "sd-90003", ship: "gallerydecision000000004", shipShort: "sd-90004" } as const;

const INK = "#1b2430", MUTED = "#697586", ACCENT = "#2f5fd0";
const text = (x: number, y: number, size: number, words: string, o: { fill?: string; weight?: number; anchor?: string } = {}) =>
  `<text x="${x}" y="${y}" font-size="${size}" font-weight="${o.weight ?? 400}" fill="${o.fill ?? INK}" text-anchor="${o.anchor ?? "start"}" font-family="Helvetica,Arial,sans-serif">${words}</text>`;
const box = (x: number, y: number, w: number, h: number, fill: string, r = 12) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}"/>`;
const screen = (alt: string, width: number, height: number, body: string, label?: string): DesignShot => ({
  src: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="#fbfaf7"/>${body}</svg>`)}`,
  alt, width, height, ...(label ? { label } : {}),
});
const person = (x: number, y: number, r: number, back: string) =>
  `<clipPath id="p${x}${y}"><circle cx="${x}" cy="${y}" r="${r}"/></clipPath><g clip-path="url(#p${x}${y})"><circle cx="${x}" cy="${y}" r="${r}" fill="${back}"/><circle cx="${x}" cy="${y - r * 0.18}" r="${r * 0.36}" fill="#f4d9c2"/><ellipse cx="${x}" cy="${y + r * 0.86}" rx="${r * 0.72}" ry="${r * 0.56}" fill="#26384f"/></g>`;
const mid = { anchor: "middle" };
const call = (y: number) => box(24, y, 342, 56, ACCENT, 28) + text(195, y + 35, 17, "Call me back", { fill: "#fff", weight: 600, ...mid });

const PHOTO = screen("The page with the caller's photo filling the top half", 390, 760,
  box(0, 0, 390, 420, "#cfe0f5", 0) + person(195, 230, 150, "#b5cdec") + text(24, 478, 32, "Nora Castell", { weight: 700 }) + text(24, 512, 18, "Calling from Harbor Dental", { fill: MUTED }) + text(24, 568, 17, "About your cleaning on Tuesday.") + call(660));
const CARD = screen("The page with the caller on a small name card", 390, 760,
  box(24, 96, 342, 300, "#ffffff", 22) + person(195, 190, 54, "#d8e6d2") + text(195, 290, 24, "Nora Castell", { weight: 700, ...mid }) + text(195, 320, 16, "Harbor Dental", { fill: MUTED, ...mid }) + text(195, 362, 15, "4 years at the front desk", { fill: MUTED, ...mid }) + text(195, 460, 18, "Calling you about Tuesday", mid) + call(660));
const NAME = screen("The page with the caller's name in very large type", 390, 760,
  text(24, 190, 62, "Nora", { weight: 700 }) + text(24, 256, 62, "Castell", { weight: 700 }) + text(24, 312, 20, "is calling from Harbor Dental", { fill: MUTED }) + box(24, 352, 342, 2, "#dedad0", 0) + text(24, 402, 18, "Your cleaning on Tuesday at 10:30") + text(24, 434, 18, "needs a new time.") + call(660));
const TODAY = screen("The page today: a number and no name", 390, 760,
  text(195, 320, 28, "(555) 010-0142", { weight: 600, ...mid }) + text(195, 356, 17, "is calling you", { fill: MUTED, ...mid }));

const bars = (x: number, y: number, w: number, n: number, gap: number) => Array.from({ length: n }, (_, i) => box(x, y + i * gap, w, 1, "#dedad0", 0)).join("");
const firms = ["Harbor Dental", "Alder Clinics", "Northline Care", "Bayside Smiles", "Juniper Health"];
const WIDE = screen("The market map on a computer: a list beside a map of clinics", 1280, 800,
  text(48, 76, 34, "Dental groups in Oregon", { weight: 700 }) + text(48, 108, 17, "42 companies, built from public records", { fill: MUTED }) + firms.map((f, i) => text(48, 190 + i * 104, 21, f, { weight: 600 }) + text(48, 218 + i * 104, 16, `${14 - i * 2} offices`, { fill: MUTED })).join("") + bars(48, 246, 380, 5, 104)
  + box(480, 40, 752, 720, "#dfe9e0", 20) + [[610, 180, 46], [820, 300, 70], [1010, 210, 38], [700, 520, 56], [960, 560, 84], [1120, 400, 30]].map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${ACCENT}" opacity="0.72"/>`).join(""), "Computer");
const PHONE = screen("The market map on a phone: the map over the list", 390, 760,
  text(24, 64, 24, "Dental groups", { weight: 700 }) + box(16, 88, 358, 300, "#dfe9e0", 18) + [[110, 180, 26], [230, 240, 44], [310, 150, 20], [140, 320, 32]].map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${ACCENT}" opacity="0.72"/>`).join("") + firms.slice(0, 4).map((f, i) => text(24, 434 + i * 80, 18, f, { weight: 600 }) + text(24, 458 + i * 80, 14, `${14 - i * 2} offices`, { fill: MUTED })).join("") + bars(24, 476, 342, 4, 80), "Phone");

export const galleryDesignCards = (now: number, viewerId: string, workspace: string, conversationId: string) => {
  const row = { conversation_id: conversationId, user_id: viewerId, workspace, kind: "single", status: "pending", blocking: false };
  return [
    {
      ...row, _id: GALLERY_DESIGNS.versions, short_id: GALLERY_DESIGNS.versionsShort, created_at: now - 50_000, updated_at: now - 50_000,
      question: "Which page should people see before we call?",
      context_md: "People do not pick up because they do not know who is calling. This page opens from the text we send first.",
      options: [{ label: "Big photo", shots: [PHOTO] }, { label: "Name card", shots: [CARD] }, { label: "Name first", shots: [NAME] }],
      today_shots: [TODAY],
    },
    {
      ...row, _id: GALLERY_DESIGNS.ship, short_id: GALLERY_DESIGNS.shipShort, created_at: now - 40_000, updated_at: now - 40_000,
      question: "Build public market maps?", context_md: "One page per market that people can search and share.",
      options: [{ label: "Build it", shots: [WIDE, PHONE] }, { label: "No" }, { label: "Revise" }],
    },
  ];
};
