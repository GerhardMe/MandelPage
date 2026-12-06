"use strict";
// ------------------ world / framebuffer ------------------
// The view center is kept exactly, as BigInt fixed point with centerP
// fraction bits, and the zoom as log2, so zooming has no depth limit.
// centerX / centerY / zoom are double approximations for display.
let centerP = 64;
let centerXFix = doubleToFixed(-0.75, centerP);
let centerYFix = 0n;
let zoomLog2 = 0;
let centerX = -0.75;
let centerY = 0.0;
let zoom = 1.0;
let fillInterior = fillInside && fillInside.checked ? 1 : 0;
let relativeContrast = true; // toggle for contrast normalization
let fullW = 0;
let fullH = 0;
const baseCanvas = document.createElement("canvas");
const baseCtx = baseCanvas.getContext("2d");
let baseValid = false;
const bufCanvas = document.createElement("canvas");
const bufCtx = bufCanvas.getContext("2d");
let lastGray = null;
let lastFbW = 0;
let lastFbH = 0;
// Julia grayscale memory (for recolor)
let lastJuliaGray = null;
let lastJuliaFbW = 0;
let lastJuliaFbH = 0;
// screen transform (pan/zoom of base image)
let viewScale = 1;
let viewOffsetX = 0;
let viewOffsetY = 0;
// device pixel ratio for crisp rendering on high-DPI screens (capped at 2 for perf)
let canvasDpr = 1;
// ------------------ helpers ------------------
// log2 of the size of one CSS pixel of the base image in the complex plane
// (4 units across the shorter side at zoom 1).
function cssPixelLog2(zLog2 = zoomLog2) {
    return Math.log2(4 / Math.max(1, Math.min(fullW, fullH))) - zLog2;
}
// log2 of the size of one framebuffer (device) pixel.
function devicePixelLog2(zLog2 = zoomLog2) {
    return Math.log2(4 / Math.max(1, Math.min(canvas.width, canvas.height))) - zLog2;
}
function setCenterExact(x, y, P, zLog2) {
    // keep enough fraction bits to address pixels at this zoom
    const newP = fixedBitsFor(devicePixelLog2(zLog2));
    centerXFix = rescale(x, P, newP);
    centerYFix = rescale(y, P, newP);
    centerP = newP;
    zoomLog2 = zLog2;
    centerX = fixedToDouble(centerXFix, centerP);
    centerY = fixedToDouble(centerYFix, centerP);
    zoom = 2 ** zoomLog2;
}
// screen (CSS px, canvas-relative) -> base image pixel
function screenToBase(sx, sy) {
    const s = viewScale || 1;
    return { bx: (sx - viewOffsetX) / s, by: (sy - viewOffsetY) / s };
}
// Exact complex coordinate of a screen point: { x, y, P }.
function screenToWorldExact(sx, sy) {
    const { bx, by } = screenToBase(sx, sy);
    // a little more precision than the current pixels need, for zooming in
    const P = centerP + 32;
    const bits = cssPixelLog2() + P;
    return {
        x: rescale(centerXFix, centerP, P) + doubleToFixed(bx - fullW / 2, bits),
        y: rescale(centerYFix, centerP, P) + doubleToFixed(by - fullH / 2, bits),
        P,
    };
}
function screenToWorld(sx, sy) {
    const pt = screenToWorldExact(sx, sy);
    return { cx: fixedToDouble(pt.x, pt.P), cy: fixedToDouble(pt.y, pt.P), exact: pt };
}
// World point -> screen. Pass an exact point ({ x, y, P }) as `exact` to
// stay accurate at deep zoom; otherwise the doubles (cx, cy) are used.
function worldToScreen(cx, cy, exact) {
    if (!fullW || !fullH) {
        return { sx: fullW / 2, sy: fullH / 2 };
    }
    const P = exact ? Math.max(exact.P, centerP) : centerP;
    const px = exact ? rescale(exact.x, exact.P, P) : doubleToFixed(cx, P);
    const py = exact ? rescale(exact.y, exact.P, P) : doubleToFixed(cy, P);
    const bits = P + cssPixelLog2();
    const bx = fullW / 2 + fixedToDouble(px - rescale(centerXFix, centerP, P), bits);
    const by = fullH / 2 + fixedToDouble(py - rescale(centerYFix, centerP, P), bits);
    const s = viewScale || 1;
    return { sx: bx * s + viewOffsetX, sy: by * s + viewOffsetY };
}
// The view currently on screen (base image + screen transform), exactly.
function getCurrentView() {
    const pt = screenToWorldExact(fullW / 2, fullH / 2);
    return { x: pt.x, y: pt.y, P: pt.P, zoomLog2: zoomLog2 + Math.log2(viewScale || 1) };
}
// Adjust the screen offset so base pixel (bx, by) sits under screen (sx, sy).
function lockBasePointToScreen(bx, by, sx, sy) {
    const s = viewScale || 1;
    viewOffsetX = sx - s * bx;
    viewOffsetY = sy - s * by;
}
function resize() {
    const rect = canvas.getBoundingClientRect();
    canvasDpr = Math.min(window.devicePixelRatio || 1, 2);
    const newW = Math.max(1, Math.floor(rect.width));
    const newH = Math.max(1, Math.floor(rect.height));
    fullW = newW;
    fullH = newH;
    // Framebuffer sizes must be integers (fractional DPR like 1.25 breaks ImageData)
    canvas.width = Math.round(fullW * canvasDpr);
    canvas.height = Math.round(fullH * canvasDpr);
    baseCanvas.width = canvas.width;
    baseCanvas.height = canvas.height;
    baseValid = false;
    lastGray = null;
    setCenterExact(centerXFix, centerYFix, centerP, zoomLog2);
    if (workerReady) {
        requestFullRender();
    }
}
window.addEventListener("resize", () => {
    resize();
    touchInteraction();
    syncJuliaCanvasSize();
    // After resize, re-render Julia at new size.
    requestJuliaRender();
});
// ------------------ glow helpers (Mandel vs Julia) ------------------
function getMandelGlowValue() {
    // Prefer a dedicated Mandel control if present
    if (typeof mandelGlow !== "undefined" && mandelGlow && mandelGlow.value != null) {
        return mandelGlow.value;
    }
    // Fallback to a generic glow slider if that's what exists
    if (typeof glow !== "undefined" && glow && glow.value != null) {
        return glow.value;
    }
    // Hard fallback: mid value
    return 50;
}
function getJuliaGlowValue() {
    if (typeof juliaGlow !== "undefined" && juliaGlow && juliaGlow.value != null) {
        return juliaGlow.value;
    }
    // If no dedicated Julia control, mirror Mandel
    return getMandelGlowValue();
}
// ------------------ contrast normalization ------------------
function normalizeContrast(gray) {
    // Remap grayscale values so min -> 0 and max -> 255
    // Skip 255 values (interior) when finding range

    const N = gray.length;
    if (N === 0) return gray;

    let minVal = 255;
    let maxVal = 0;

    for (let i = 0; i < N; i++) {
        const v = gray[i];
        if (v === 255) continue; // skip interior
        if (v < minVal) minVal = v;
        if (v > maxVal) maxVal = v;
    }

    // If only interior pixels exist, return as-is
    // If all non-interior values are the same, return as-is

    if (minVal >= maxVal) return gray;

    const out = new Uint8Array(N);
    const range = maxVal - minVal;
    const scale = 255 / range;

    for (let i = 0; i < N; i++) {
        const v = gray[i];
        if (v === 255) {
            out[i] = 255; // preserve interior
        } else {
            out[i] = Math.round((v - minVal) * scale);
        }
    }

    return out;
}
// ------------------ drawing helpers ------------------
function clamp01(x) {
    if (!Number.isFinite(x)) return 0;
    if (x < 0) return 0;
    if (x > 1) return 1;
    return x;
}
function clampInt(x, lo, hi) {
    const n = Number(x);
    if (!Number.isFinite(n)) return lo;
    const v = Math.trunc(n);
    return Math.max(lo, Math.min(hi, v));
}
function getSharedColorHex() {
    if (typeof fc !== "undefined" && fc && typeof fc.value === "string") {
        return fc.value;
    }
    return "#ffffff";
}
function colorizeGray(gray, opts = {}) {

    const N = gray.length | 0;
    const out = new Uint8ClampedArray(N * 4);
    const colorHex = typeof opts.colorHex === "string" ? opts.colorHex : getSharedColorHex();
    const color = hexToRgb(colorHex);
    const glow = clampInt(opts.glow, 0, 100);
    const fill = !!opts.fillInterior;
    // Keep the old feel, but make it explicit and numerically stable.
    // 0..50: power curve (more contrast control)
    // 50..100: band/burn (more "glow"/edge emphasis)
    const lowMode = glow <= 50;
    let lowExp = 1;
    let lowToLinear = 0;
    if (lowMode) {
        const t = glow / 50; // 0..1
        // At 0 -> exp ~3 (darker), at 50 -> exp ~0.25 (brighter)
        lowExp = 3.0 + (0.25 - 3.0) * t;
        lowToLinear = t;
    }
    let bandWidth = 1;
    let highToLinear = 0;
    if (!lowMode) {
        const u = (glow - 50) / 50; // 0..1
        bandWidth = 1 - 0.8 * u; // 1..0.2
        highToLinear = 1 - u; // 1..0
    }
    let o = 0;
    for (let i = 0; i < N; i++) {
        const v = gray[i] | 0;
        const gNorm = v / 255;
        let w;
        if (gNorm <= 0) {
            w = 0;
        } else if (fill && v === 255) {
            w = 1;
        } else if (lowMode) {
            // Smooth contrast curve blended toward linear.
            const curved = clamp01(Math.pow(gNorm, lowExp));
            w = curved * (1 - lowToLinear) + gNorm * lowToLinear;
        } else {
            // Burn into a band near the top.
            const burn = gNorm >= bandWidth ? 1 : gNorm / (bandWidth || 1e-9);
            w = burn * (1 - highToLinear) + gNorm * highToLinear;
        }
        const r = color.r * w;
        const g = color.g * w;
        const b = color.b * w;
        out[o++] = r;
        out[o++] = g;
        out[o++] = b;
        out[o++] = 255;
    }
    return out;
}
function redrawFromBase() {
    if (!baseValid) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(viewScale, 0, 0, viewScale, viewOffsetX * canvasDpr, viewOffsetY * canvasDpr);
    ctx.drawImage(baseCanvas, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
}
function redrawFullColored(gray, fbW, fbH) {
    // Mandelbrot uses its own glow control
    const colored = colorizeGray(gray, {
        colorHex: getSharedColorHex(),
        glow: getMandelGlowValue(),
        fillInterior,
        relativeContrast,
    });
    bufCanvas.width = fbW;
    bufCanvas.height = fbH;
    const img = new ImageData(colored, fbW, fbH);
    bufCtx.putImageData(img, 0, 0);
    baseCtx.setTransform(1, 0, 0, 1, 0, 0);
    baseCtx.clearRect(0, 0, baseCanvas.width, baseCanvas.height);
    baseCtx.drawImage(bufCanvas, 0, 0, fbW, fbH, 0, 0, baseCanvas.width, baseCanvas.height);
    baseValid = true;
}
function recolorFromLastGray() {
    if (!lastGray || lastFbW <= 0 || lastFbH <= 0) return;
    redrawFullColored(lastGray, lastFbW, lastFbH);
    redrawFromBase();
}
// Julia recolor using same colorizeGray but its own glow factor
function recolorJuliaFromLastGray() {
    if (
        !juliaCanvas ||
        !lastJuliaGray ||
        lastJuliaFbW <= 0 ||
        lastJuliaFbH <= 0
    ) {
        return;
    }
    const jctx = juliaCanvas.getContext("2d");
    if (!jctx) return;
    const colored = colorizeGray(lastJuliaGray, {
        colorHex: getSharedColorHex(),
        glow: getJuliaGlowValue(),
        fillInterior,
        relativeContrast,
    });
    const img = new ImageData(colored, lastJuliaFbW, lastJuliaFbH);
    // Reuse a single temp canvas (avoid per-input allocations).
    if (!recolorJuliaFromLastGray._tmp) {
        recolorJuliaFromLastGray._tmp = document.createElement("canvas");
    }
    const tmp = recolorJuliaFromLastGray._tmp;
    tmp.width = lastJuliaFbW;
    tmp.height = lastJuliaFbH;
    const tctx = tmp.getContext("2d");
    tctx.putImageData(img, 0, 0);
    const outW = juliaCanvas.width;
    const outH = juliaCanvas.height;
    jctx.clearRect(0, 0, outW, outH);
    jctx.drawImage(tmp, 0, 0, lastJuliaFbW, lastJuliaFbH, 0, 0, outW, outH);
}
// ------------------ bake zoom/pan into base + reset view ------------------
function bakeTransformIntoBase() {
    if (!baseValid) return;
    if (viewScale === 1 && viewOffsetX === 0 && viewOffsetY === 0) return;
    const tmp = document.createElement("canvas");
    tmp.width = baseCanvas.width;
    tmp.height = baseCanvas.height;
    const tctx = tmp.getContext("2d");
    tctx.setTransform(viewScale, 0, 0, viewScale, viewOffsetX * canvasDpr, viewOffsetY * canvasDpr);
    tctx.drawImage(baseCanvas, 0, 0);
    baseCtx.setTransform(1, 0, 0, 1, 0, 0);
    baseCtx.clearRect(0, 0, baseCanvas.width, baseCanvas.height);
    baseCtx.drawImage(tmp, 0, 0);
    baseValid = true;
}
function commitVisualAndReset() {
    const view = getCurrentView();
    bakeTransformIntoBase();
    setCenterExact(view.x, view.y, view.P, view.zoomLog2);
    viewScale = 1;
    viewOffsetX = 0;
    viewOffsetY = 0;
    setZoomStatus();
    redrawFromBase();
}
// shared helper from original file
function hexToRgb(hex) {
    let h = hex.replace("#", "");
    if (h.length === 3) {
        h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    }
    const num = parseInt(h, 16);
    return {
        r: (num >> 16) & 255,
        g: (num >> 8) & 255,
        b: num & 255,
    };
}