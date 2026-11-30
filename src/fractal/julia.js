// Julia set preview, rendered directly with WebGL2 (float precision, so its
// own zoom is limited; the Mandelbrot view is the deep one).
// Coloring mirrors palette.js.

import { attachGestures } from "./gestures.js";
import { BAND_DENSITY, glowWidth, hexToRgb01 } from "./palette.js";

const VS = `#version 300 es
in vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }`;

const FS = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform vec2 uCenter;
uniform float uPx;      // complex units per device pixel
uniform float uDpr;
uniform vec2 uC;
uniform int uMaxIter;
uniform vec3 uColor;
uniform float uGlow;    // halo width in CSS pixels (bands shading)
uniform float uCurve;   // glow slider 0..100 (glow mode)
uniform int uMode;      // 0 glow, 1 bands
uniform int uFill;
uniform float uBand;
out vec4 outColor;

vec3 shade(vec2 frag) {
    vec2 z = (frag - 0.5 * uRes) * uPx + uCenter;
    vec2 dz = vec2(1.0, 0.0);
    float dzLog2 = 0.0;
    float r2 = dot(z, z);
    int i = 0;
    for (; i < uMaxIter; i++) {
        if (r2 > 65536.0) break;
        dz = 2.0 * vec2(z.x * dz.x - z.y * dz.y, z.x * dz.y + z.y * dz.x);
        if (max(abs(dz.x), abs(dz.y)) > 1e18) {
            dz *= 1e-18;
            dzLog2 += 59.794705708;
        }
        z = vec2(z.x * z.x - z.y * z.y, 2.0 * z.x * z.y) + uC;
        r2 = dot(z, z);
    }
    if (i >= uMaxIter) return uFill == 1 ? uColor : vec3(0.0);
    float lz = 0.5 * log(r2);
    float nu = float(i) + 1.0 - log2(lz / log(256.0));
    float lde = log2(sqrt(r2) * lz) - log2(length(dz)) - dzLog2 - log2(uPx) - log2(uDpr);
    float dist = exp2(clamp(lde, -30.0, 60.0));
    if (uMode == 0) {
        // original look: escape time relative to the limit, glow curve
        float g = clamp(nu / float(uMaxIter), 0.0, 1.0);
        float w;
        if (uCurve <= 50.0) {
            float t = uCurve / 50.0;
            w = pow(g, 3.0 - 2.75 * t) * (1.0 - t) + g * t;
        } else {
            float u = (uCurve - 50.0) / 50.0;
            w = min(1.0, g / (1.0 - 0.8 * u)) * u + g * (1.0 - u);
        }
        return uColor * w;
    }
    float t = log(nu + 1.0) * uBand;
    float w = 0.5 - 0.5 * cos(6.283185307 * fract(t));
    vec3 dark = uColor * 0.1;
    vec3 light = uColor + (1.0 - uColor) * 0.55;
    float s = 0.3 + 0.7 * pow(pow(1.0 + dist / (uGlow * 8.0), -1.5), 0.4);
    return mix(dark, light, w) * s;
}

void main() {
    vec3 acc = vec3(0.0);
    acc += shade(gl_FragCoord.xy + vec2(-0.25, -0.25));
    acc += shade(gl_FragCoord.xy + vec2(0.25, -0.25));
    acc += shade(gl_FragCoord.xy + vec2(-0.25, 0.25));
    acc += shade(gl_FragCoord.xy + vec2(0.25, 0.25));
    outColor = vec4(acc * 0.25, 1.0);
}`;

const HOME_SPAN = 3.2;
const MIN_SPAN = 2e-5; // float precision limit

export class JuliaView {
    constructor(canvas, hooks = {}) {
        this.canvas = canvas;
        this.hooks = hooks;
        this.c = { x: -0.5125, y: -0.5214 };
        this.center = { x: 0, y: 0 };
        this.span = HOME_SPAN; // complex units across the shorter side
        this.autoIter = true;
        this.iterations = 500;
        this.style = { color: "#00ffff", mode: "glow", glow: 30, fill: false };
        this.cssW = 1;
        this.cssH = 1;
        this.dpr = 1;
        this.dirty = false;
        this.visible = false;

        const gl = canvas.getContext("webgl2", { antialias: false, alpha: false });
        this.gl = gl;
        if (!gl) {
            this.failed = "WebGL2 is not available";
            return;
        }
        try {
            this.program = link(gl, VS, FS);
        } catch (err) {
            this.failed = String(err.message || err);
            return;
        }
        this.u = {};
        for (const name of ["uRes", "uCenter", "uPx", "uDpr", "uC", "uMaxIter", "uColor", "uGlow", "uMode", "uFill", "uBand", "uCurve"]) {
            this.u[name] = gl.getUniformLocation(this.program, name);
        }
        const buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
        const loc = gl.getAttribLocation(this.program, "p");
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

        attachGestures(canvas, {
            pan: (dx, dy) => {
                const px = this.pxCss;
                this.center.x -= dx * px;
                this.center.y += dy * px;
                this.invalidate();
            },
            zoom: (f, x, y) => this.zoomAt(f, x, y),
            doubleTap: (x, y) => this.zoomAt(2, x, y),
            twoFingerTap: (x, y) => this.zoomAt(0.5, x, y),
        });
    }

    get pxCss() {
        return this.span / Math.min(this.cssW, this.cssH);
    }

    get maxIter() {
        if (!this.autoIter) return Math.max(1, Math.min(50000, this.iterations | 0));
        return Math.round(300 + 60 * Math.max(0, Math.log2(HOME_SPAN / this.span)));
    }

    zoomAt(f, x, y) {
        const px = this.pxCss;
        const wx = this.center.x + (x - this.cssW / 2) * px;
        const wy = this.center.y - (y - this.cssH / 2) * px;
        this.span = Math.min(HOME_SPAN * 4, Math.max(MIN_SPAN, this.span / f));
        const npx = this.pxCss;
        this.center.x = wx - (x - this.cssW / 2) * npx;
        this.center.y = wy + (y - this.cssH / 2) * npx;
        this.invalidate();
    }

    reset() {
        this.center = { x: 0, y: 0 };
        this.span = HOME_SPAN;
        this.invalidate();
    }

    resize(cssW, cssH, dpr) {
        this.cssW = Math.max(1, cssW);
        this.cssH = Math.max(1, cssH);
        this.dpr = dpr;
        this.canvas.width = Math.round(this.cssW * dpr);
        this.canvas.height = Math.round(this.cssH * dpr);
        this.invalidate();
    }

    setC(x, y) {
        this.c = { x, y };
        this.invalidate();
    }

    setStyle(patch) {
        Object.assign(this.style, patch);
        this.invalidate();
    }

    invalidate() {
        if (this.dirty || !this.gl || this.failed) return;
        this.dirty = true;
        requestAnimationFrame(() => {
            this.dirty = false;
            if (this.visible) this.draw();
        });
    }

    draw() {
        const { gl, u, canvas } = this;
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.useProgram(this.program);
        gl.uniform2f(u.uRes, canvas.width, canvas.height);
        gl.uniform2f(u.uCenter, this.center.x, this.center.y);
        gl.uniform1f(u.uPx, this.pxCss / this.dpr);
        gl.uniform1f(u.uDpr, this.dpr);
        gl.uniform2f(u.uC, this.c.x, this.c.y);
        gl.uniform1i(u.uMaxIter, this.maxIter);
        gl.uniform3fv(u.uColor, hexToRgb01(this.style.color));
        gl.uniform1f(u.uGlow, glowWidth(this.style.glow));
        gl.uniform1f(u.uCurve, this.style.glow);
        gl.uniform1i(u.uMode, this.style.mode === "bands" ? 1 : 0);
        gl.uniform1i(u.uFill, this.style.fill ? 1 : 0);
        gl.uniform1f(u.uBand, BAND_DENSITY);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        this.hooks.onDraw?.(this);
    }
}

function link(gl, vsSrc, fsSrc) {
    const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || "shader error");
        return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || "link error");
    return p;
}
