/**
 * The Kima logo's gradient, sampled down the centre bar of the Kima image: amber at the top through rose and
 * violet to azure. The logo mark draws it top to bottom.
 */
const BRAND_STOPS: ReadonlyArray<readonly [position: number, hex: string]> = [
    [0.02, "#fca506"], [0.09, "#fdac15"], [0.17, "#fdb530"], [0.24, "#fcb253"], [0.31, "#f69472"],
    [0.39, "#e86690"], [0.46, "#cd45aa"], [0.54, "#a633c2"], [0.61, "#7731d2"], [0.69, "#483ad9"],
    [0.76, "#234ed9"], [0.83, "#0e6bd3"], [0.91, "#0583cd"], [0.98, "#0191c9"],
];

/** The gradient as CSS, top (amber) to bottom (azure). */
export const BRAND_GRADIENT_CSS = `linear-gradient(180deg, ${BRAND_STOPS.map(([p, hex]) => `${hex} ${Math.round(p * 100)}%`).join(", ")})`;
