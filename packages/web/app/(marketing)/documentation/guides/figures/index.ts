import { figureLoader } from "../../../content/loaders";

/** A guide's figures: named exports of ./<slug>.tsx (see content/figures.ts). */
export const guideFigure = figureLoader(import.meta.glob("./*.tsx"));
