import { figureLoader } from "../../content/loaders";

/** A post's figures: named exports of ./<slug>.tsx (see content/figures.ts). */
export const postFigure = figureLoader(import.meta.glob("./*.tsx"));
