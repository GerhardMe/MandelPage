// Coloring:
//   glow  - the original look: smooth iteration count, normalized to the
//           frame's range (the old "normalize" button, done automatically),
//           through the glow curve, in the accent color
//   bands - smooth iteration count on a log scale, shaded by the distance
//           estimate
// The Julia shader (julia.js) implements the same formulas in GLSL.

export const NU_INTERIOR = -1; // proven interior
export const NU_GLITCH = -2; // needs another reference
export const NU_MAXITER = -3; // ran out of iterations (shown as interior)

const LDE_MIN = -10;
const LDE_STEPS = 16; // LUT entries per octave of distance
const LDE_N = 80 * LDE_STEPS;
const BAND_N = 512;
export const BAND_DENSITY = 2.5;

export function hexToRgb01(hex) {
    const n = parseInt(String(hex).replace("#", ""), 16) || 0;
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

// Glow halo width in CSS pixels for slider value 0..100.
export function glowWidth(glow) {
    return 2 ** ((glow - 50) / 12.5);
}

export function glowIntensity(distCss, g) {
    return (1 + distCss / g) ** -1.5;
}

// The original glow curve: brightness 0..1 for normalized escape time g.
//   glow 0..50:  power curve, exponent 3 -> 0.25, blended toward linear
//   glow 50..100: burns into a band near the top, blended from linear
export function glowCurve(g, glow) {
    if (g <= 0) return 0;
    if (g >= 1) return 1;
    if (glow <= 50) {
        const t = glow / 50;
        return g ** (3 + (0.25 - 3) * t) * (1 - t) + g * t;
    }
    const u = (glow - 50) / 50;
    const band = 1 - 0.8 * u;
    return Math.min(1, g / band) * u + g * (1 - u);
}

const CURVE_N = 1024;

export class Colorizer {
    constructor() {
        this.settings = { color: "#00ffff", mode: "glow", glow: 80, fill: false, dpr: 1 };
        this.lo = 0; // escape-time range mapped to 0..1 in glow mode
        this.range = 200;
        this.build();
    }

    set(patch) {
        Object.assign(this.settings, patch);
        this.build();
    }

    build() {
        const { color, glow, fill, dpr, mode } = this.settings;
        const c = hexToRgb01(color);
        const g = glowWidth(glow);
        this.mode = mode;

        this.curveLut = new Uint8ClampedArray((CURVE_N + 1) * 3);
        for (let k = 0; k <= CURVE_N; k++) {
            const w = glowCurve(k / CURVE_N, glow);
            for (let ch = 0; ch < 3; ch++) this.curveLut[k * 3 + ch] = 255 * c[ch] * w + 0.5;
        }

        // bands mode: shade per distance to the boundary
        this.shadeLut = new Float32Array(LDE_N);
        for (let k = 0; k < LDE_N; k++) {
            const dist = 2 ** (k / LDE_STEPS + LDE_MIN) / dpr;
            this.shadeLut[k] = 0.3 + 0.7 * glowIntensity(dist, g * 8) ** 0.4;
        }

        // bands: dark tint -> color -> light tint, cyclic
        this.bandLut = new Float32Array(BAND_N * 3);
        for (let k = 0; k < BAND_N; k++) {
            const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / BAND_N);
            for (let ch = 0; ch < 3; ch++) {
                const dark = c[ch] * 0.1;
                const light = c[ch] + (1 - c[ch]) * 0.55;
                this.bandLut[k * 3 + ch] = 255 * (dark + (light - dark) * w);
            }
        }

        this.interior = fill ? c.map((v) => v * 255) : [0, 0, 0];
    }

    // Paint the w*h rect at (x, y) of full-frame buffers (row stride `stride`)
    // into `out` (w*h*4 RGBA). Unknown pixels are left untouched.
    paint(nuBuf, ldeBuf, stride, x, y, w, h, out) {
        const { curveLut, shadeLut, bandLut, interior } = this;
        const lo = this.lo, scale = CURVE_N / this.range;
        const bands = this.mode === "bands";
        let o = 0;
        for (let j = 0; j < h; j++) {
            let p = (y + j) * stride + x;
            for (let i = 0; i < w; i++, p++, o += 4) {
                const nu = nuBuf[p];
                // not computed yet, or waiting for another reference
                if (nu !== nu || nu === NU_GLITCH) continue;
                out[o + 3] = 255;
                if (nu === NU_INTERIOR || nu === NU_MAXITER) {
                    out[o] = interior[0];
                    out[o + 1] = interior[1];
                    out[o + 2] = interior[2];
                    continue;
                }
                if (!bands) {
                    let k = ((nu - lo) * scale) | 0;
                    k = (k < 0 ? 0 : k > CURVE_N ? CURVE_N : k) * 3;
                    out[o] = curveLut[k];
                    out[o + 1] = curveLut[k + 1];
                    out[o + 2] = curveLut[k + 2];
                } else {
                    let k = ((ldeBuf[p] - LDE_MIN) * LDE_STEPS) | 0;
                    k = k < 0 ? 0 : k >= LDE_N ? LDE_N - 1 : k;
                    const t = Math.log(nu + 1) * BAND_DENSITY;
                    const b = (((t - Math.floor(t)) * BAND_N) | 0) * 3;
                    const s = shadeLut[k];
                    out[o] = bandLut[b] * s;
                    out[o + 1] = bandLut[b + 1] * s;
                    out[o + 2] = bandLut[b + 2] * s;
                }
            }
        }
    }
}
