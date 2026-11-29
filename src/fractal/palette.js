// Coloring. Independent of the iteration limit, so raising iterations never
// washes the image out (no more "normalize" button):
//   glow  - brightness from the distance estimate (distance to the set's
//           boundary in screen pixels): thin bright filaments with a halo
//   bands - smooth iteration count on a log scale, shaded by the glow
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

export class Colorizer {
    constructor() {
        this.settings = { color: "#00ffff", mode: "glow", glow: 55, fill: false, dpr: 1 };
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

        // glow mode: final color per distance; bands mode: shade per distance
        this.glowLut = new Uint8ClampedArray(LDE_N * 3);
        this.shadeLut = new Float32Array(LDE_N);
        for (let k = 0; k < LDE_N; k++) {
            const dist = 2 ** (k / LDE_STEPS + LDE_MIN) / dpr;
            const I = glowIntensity(dist, g);
            const hot = I ** 4 * 0.6;
            for (let ch = 0; ch < 3; ch++) {
                this.glowLut[k * 3 + ch] = 255 * (c[ch] * I + (1 - c[ch]) * hot);
            }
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
        const { glowLut, shadeLut, bandLut, interior } = this;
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
                let k = ((ldeBuf[p] - LDE_MIN) * LDE_STEPS) | 0;
                k = k < 0 ? 0 : k >= LDE_N ? LDE_N - 1 : k;
                if (!bands) {
                    out[o] = glowLut[k * 3];
                    out[o + 1] = glowLut[k * 3 + 1];
                    out[o + 2] = glowLut[k * 3 + 2];
                } else {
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
