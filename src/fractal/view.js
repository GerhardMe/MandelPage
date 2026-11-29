// View on the complex plane: an exact center (BigInt fixed point) plus a zoom.
//
// Screen convention: device pixel offsets (ox, oy) are measured from the
// screen center, x to the right and y DOWN. The imaginary axis points up, so
// a pixel offset oy corresponds to -oy * pixelSize in the imaginary part.

import { doubleToFixed, fixedToDouble, parseDecimal, rescale, toDecimal } from "./bigfixed.js";

// Width of the complex plane across the shorter screen side at zoom 1.
export const BASE_SPAN = 4;
export const HOME = { re: "-0.75", im: "0", zoomLog2: -0.2 };

export class View {
    constructor(cx, cy, P, zoomLog2) {
        this.cx = cx;
        this.cy = cy;
        this.P = P;
        this.zoomLog2 = zoomLog2;
    }

    static fromDecimal(re, im, zoomLog2) {
        const v = new View(0n, 0n, 64, zoomLog2);
        v.ensurePrecision(1024);
        const x = parseDecimal(re, v.P);
        const y = parseDecimal(im, v.P);
        if (x == null || y == null) return null;
        v.cx = x;
        v.cy = y;
        return v;
    }

    static home() {
        return View.fromDecimal(HOME.re, HOME.im, HOME.zoomLog2);
    }

    clone() {
        return new View(this.cx, this.cy, this.P, this.zoomLog2);
    }

    // log2 of the size of one device pixel in the complex plane.
    pixelLog2(minDim) {
        return Math.log2(BASE_SPAN / minDim) - this.zoomLog2;
    }

    // Fraction bits needed so the center can address individual pixels.
    static bitsFor(pixelLog2) {
        return Math.max(64, 32 * Math.ceil((-Math.floor(pixelLog2) + 64) / 32));
    }

    // Grow precision when zooming in; shrink lazily when zooming far out.
    ensurePrecision(minDim) {
        const need = View.bitsFor(this.pixelLog2(minDim));
        if (need > this.P || need <= this.P - 96) {
            this.cx = rescale(this.cx, this.P, need);
            this.cy = rescale(this.cy, this.P, need);
            this.P = need;
        }
    }

    // round(pixels * pixelSize) as fixed point at this view's precision
    pixelsToFixed(pixels, pixelLog2) {
        return doubleToFixed(pixels, pixelLog2 + this.P);
    }

    pan(ox, oy, minDim) {
        const px = this.pixelLog2(minDim);
        this.cx -= this.pixelsToFixed(ox, px);
        this.cy += this.pixelsToFixed(oy, px);
    }

    // Zoom by `factor`, keeping the point at pixel offset (ox, oy) fixed.
    zoomAt(factor, ox, oy, minDim) {
        const before = this.pixelLog2(minDim);
        this.zoomLog2 += Math.log2(factor);
        this.ensurePrecision(minDim);
        const after = this.pixelLog2(minDim);
        this.cx += this.pixelsToFixed(ox, before) - this.pixelsToFixed(ox, after);
        this.cy -= this.pixelsToFixed(oy, before) - this.pixelsToFixed(oy, after);
    }

    // Exact complex coordinate of the point at pixel offset (ox, oy).
    pointAt(ox, oy, minDim) {
        const px = this.pixelLog2(minDim);
        return {
            x: this.cx + this.pixelsToFixed(ox, px),
            y: this.cy - this.pixelsToFixed(oy, px),
            P: this.P,
        };
    }

    // Pixel offset (ox, oy) of an exact point relative to this view's center.
    offsetOf(pt, minDim) {
        const P = Math.max(this.P, pt.P);
        const dx = rescale(pt.x, pt.P, P) - rescale(this.cx, this.P, P);
        const dy = rescale(pt.y, pt.P, P) - rescale(this.cy, this.P, P);
        const px = this.pixelLog2(minDim);
        return { ox: fixedToDouble(dx, P + px), oy: -fixedToDouble(dy, P + px) };
    }

    centerDouble() {
        return { x: fixedToDouble(this.cx, this.P), y: fixedToDouble(this.cy, this.P) };
    }

    // Decimal center with as many digits as the zoom makes meaningful.
    toDecimal(minDim) {
        const digits = Math.max(4, Math.ceil(-this.pixelLog2(minDim) * Math.LOG10E * Math.LN2) + 3);
        return { re: toDecimal(this.cx, this.P, digits), im: toDecimal(this.cy, this.P, digits) };
    }
}

// "1.23e+45" style zoom readout for any zoom, even beyond double range.
export function formatZoom(zoomLog2) {
    const l10 = zoomLog2 * Math.log10(2);
    if (l10 < 4) return (2 ** zoomLog2).toFixed(l10 < 1 ? 2 : 0);
    const e = Math.floor(l10);
    return `${(10 ** (l10 - e)).toFixed(2)}e${e}`;
}
