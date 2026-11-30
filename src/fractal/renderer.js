// Progressive, multi-worker Mandelbrot renderer.
//
// A *frame* renders one view. Its life:
//   1. Reproject the previous frame's image into place (never a black screen).
//   2. Get a reference orbit (unless pixels are large enough for plain
//      doubles). An existing one is reused while it is precise enough and
//      near; otherwise a new one is computed, preferably at the deepest point
//      of the previous image.
//   3. Preview: all tiles at 16px then 4px blocks, center first. In auto
//      mode the iteration limit doubles while preview pixels are unresolved
//      (neither escaped nor proven interior). The preview also sets the
//      color range.
//   4. Scan: the full-resolution pass in full-width strips, revealed
//      strictly top to bottom, with a band in the accent color on the next
//      strip (as the original renderer did).
//   5. Fix glitches (pixels the reference could not serve) with extra
//      references, and keep deepening while full-resolution pixels are
//      unresolved, re-rendering only those pixels.
// Any view change starts a new frame; stale results are dropped.

import { toLimbs, rescale } from "./bigfixed.js";
import { Colorizer, NU_GLITCH, NU_INTERIOR, NU_MAXITER } from "./palette.js";
import { View } from "./view.js";

const TILE = 64;
const PREVIEW_LEVELS = [4, 2];
const DIRECT_PE = -17; // pixels >= 2^-17: plain doubles are accurate enough
const MAX_GLITCH_REFS = 8;
const MAX_ESCALATIONS = 6;
export const ITER_CAP = 4_000_000;

function makeWorker() {
    return new Worker(new URL("./render.worker.js", import.meta.url), { type: "module" });
}

function makeSlot() {
    const canvas = document.createElement("canvas");
    return { canvas, ctx: canvas.getContext("2d"), nu: null, lde: null, W: 0, H: 0 };
}

export class Renderer {
    constructor(canvas, hooks = {}) {
        this.canvas = canvas;
        this.ctx = canvas.getContext("2d", { alpha: false });
        this.hooks = hooks; // onDraw(view), onStatus(status), onFrameDone(frame)
        this.colorizer = new Colorizer();
        this.settings = { autoIter: true, iterations: 1000 };
        this.view = View.home();
        this.W = 1;
        this.H = 1;
        this.frame = null;
        this.gen = 0;
        this.slots = [makeSlot(), makeSlot()];
        this.tmp = document.createElement("canvas");
        this.tmpCtx = this.tmp.getContext("2d");
        this.auto = { iter: 0, zoomLog2: 0 };
        this.refs = new Map();
        this.nextRefId = 1;
        this.primary = null;
        this.refJob = null;
        this.status = { phase: "starting", progress: 0, error: "" };

        const n = Math.max(1, Math.min(12, (navigator.hardwareConcurrency || 4) - 1));
        this.pool = [];
        this.idle = [];
        for (let i = 0; i < n; i++) {
            const w = makeWorker();
            w.refs = new Set();
            w.onmessage = (e) => this.onTileWorker(w, e.data);
            w.onerror = (e) => this.fail(`render worker: ${e.message || "crashed"}`);
            this.pool.push(w);
        }
        this.refWorker = makeWorker();
        this.refWorker.onmessage = (e) => this.onRefWorker(e.data);
        this.refWorker.onerror = (e) => this.fail(`reference worker: ${e.message || "crashed"}`);
        this.refWorkerCurrent = null;

        this.needsFrame = false;
        this.needsDraw = false;
        this.rafPending = false;
    }

    // ------------------------------------------------------------------
    // public API

    resize(cssW, cssH, dpr) {
        const W = Math.max(1, Math.round(cssW * dpr));
        const H = Math.max(1, Math.round(cssH * dpr));
        this.colorizer.set({ dpr });
        if (W === this.W && H === this.H) return;
        this.W = W;
        this.H = H;
        this.canvas.width = W;
        this.canvas.height = H;
        this.scheduleFrame();
    }

    get minDim() {
        return Math.min(this.W, this.H);
    }

    setView(view) {
        this.view = view;
        this.scheduleFrame();
    }

    rerender() {
        this.scheduleFrame();
    }

    // Palette changed: repaint the current frame from its iteration data.
    recolor() {
        const f = this.frame;
        if (!f) return;
        this.paintRect(f, 0, 0, f.W, f.H);
        if (f.scanStrip) this.drawScanline(f);
        this.requestDraw();
    }

    // ------------------------------------------------------------------
    // scheduling

    scheduleFrame() {
        this.needsFrame = true;
        this.kick();
    }

    requestDraw() {
        this.needsDraw = true;
        this.kick();
    }

    kick() {
        if (this.rafPending) return;
        this.rafPending = true;
        requestAnimationFrame(() => {
            this.rafPending = false;
            if (this.needsFrame) {
                this.needsFrame = false;
                this.startFrame();
                this.needsDraw = true;
            }
            if (this.needsDraw) {
                this.needsDraw = false;
                this.draw();
            }
        });
    }

    // Affine map from a frame's pixels to the screen pixels of `view`.
    warp(from, view) {
        const { W, H, minDim } = this;
        const a = 2 ** (from.pxLog2 - view.pixelLog2(minDim));
        const off = view.offsetOf({ x: from.view.cx, y: from.view.cy, P: from.view.P }, minDim);
        return [a, 0, 0, a, W / 2 + off.ox - (a * from.W) / 2, H / 2 + off.oy - (a * from.H) / 2];
    }

    draw() {
        const { ctx, W, H } = this;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, W, H);
        const f = this.frame;
        if (f) {
            const m = this.warp(f, this.view);
            const identity = m[0] === 1 && Math.abs(m[4]) < 1e-6 && Math.abs(m[5]) < 1e-6;
            ctx.imageSmoothingEnabled = !identity;
            ctx.setTransform(...m);
            ctx.drawImage(f.slot.canvas, 0, 0);
            ctx.setTransform(1, 0, 0, 1, 0, 0);
        }
        this.hooks.onDraw?.(this.view);
        this.hooks.onStatus?.(this.statusSnapshot());
    }

    statusSnapshot() {
        const f = this.frame;
        return {
            ...this.status,
            maxIter: f ? f.maxIter : 0,
            bits: f && !f.direct ? f.view.P : 0,
            refs: f ? (f.primary ? 1 : 0) + f.refs.length : 0,
            ms: f && f.done ? f.ms : null,
        };
    }

    setStatus(patch) {
        Object.assign(this.status, patch);
        this.requestDraw();
    }

    fail(message) {
        console.error(message);
        this.setStatus({ error: message });
    }

    // ------------------------------------------------------------------
    // frames

    chooseMaxIter(view) {
        if (!this.settings.autoIter) return Math.max(1, Math.min(ITER_CAP, this.settings.iterations | 0));
        // starting point only; frames deepen themselves while pixels escape late
        const base = Math.round(256 + 12 * Math.max(0, view.zoomLog2));
        let carry = this.auto.iter;
        if (view.zoomLog2 < this.auto.zoomLog2) carry *= 0.5 ** ((this.auto.zoomLog2 - view.zoomLog2) / 8);
        return Math.min(ITER_CAP, Math.max(base, Math.round(carry)));
    }

    startFrame() {
        const prev = this.frame;
        if (prev) {
            prev.stale = true;
            prev.drainResolve?.();
        }
        const { W, H, minDim } = this;
        const view = this.view.clone();
        view.ensurePrecision(minDim);
        const pxLog2 = view.pixelLog2(minDim);
        const pe = Math.floor(pxLog2);

        const slot = prev && prev.slot === this.slots[0] ? this.slots[1] : this.slots[0];
        if (slot.W !== W || slot.H !== H) {
            slot.canvas.width = W;
            slot.canvas.height = H;
            slot.nu = new Float32Array(W * H);
            slot.lde = new Float32Array(W * H);
            slot.W = W;
            slot.H = H;
        }
        slot.nu.fill(NaN);
        const sctx = slot.ctx;
        sctx.setTransform(1, 0, 0, 1, 0, 0);
        sctx.fillStyle = "#000";
        sctx.fillRect(0, 0, W, H);

        const f = {
            gen: ++this.gen,
            view, W, H, minDim, pxLog2, pe,
            pm: 2 ** (pxLog2 - pe),
            slot,
            direct: pe >= DIRECT_PE,
            maxIter: this.chooseMaxIter(view),
            tx: Math.ceil(W / TILE),
            ty: Math.ceil(H / TILE),
            queue: [], qhead: 0, inflight: 0, done: false, stale: false,
            primary: null, refs: [], refOffsets: new Map(),
            glitchRefs: 0, escalations: 0,
            scanY: 0, scanStrip: 0, scanDone: new Map(),
            t0: performance.now(), ms: 0,
        };
        if (prev) {
            sctx.imageSmoothingEnabled = true;
            sctx.setTransform(...this.warp(prev, view));
            sctx.drawImage(prev.slot.canvas, 0, 0);
            sctx.setTransform(1, 0, 0, 1, 0, 0);
        }
        this.frame = f;
        this.gcRefs();
        this.status.error = "";
        this.runFrame(f, prev).catch((err) => this.fail(String(err && err.message || err)));
    }

    async runFrame(f, prev) {
        if (!f.direct) {
            this.setStatus({ phase: "reference", progress: 0 });
            const ref = await this.primaryRefFor(f, prev);
            if (f.stale || !ref) return;
            f.primary = ref;
        }
        this.setStatus({ phase: "rendering", progress: 0 });
        this.queueTiles(f, this.allTiles(f), PREVIEW_LEVELS, "all", f.primary);
        await this.drain(f);
        if (f.stale) return;

        // settle the iteration depth on the cheap preview
        for (;;) {
            const st = this.scan(f);
            if (!this.wantsDeeper(f, st)) break;
            if (!(await this.deepen(f))) break;
            if (f.stale) return;
            this.queueTiles(f, st.unresolvedTiles, [PREVIEW_LEVELS.at(-1)], "maxiter", f.primary);
            await this.drain(f);
            if (f.stale) return;
        }
        this.updateRange(f);

        this.setStatus({ phase: "scanning", progress: 0 });
        this.queueScan(f, f.primary);
        await this.drain(f);
        if (f.stale) return;

        for (;;) {
            const st = this.scan(f);
            if (st.glitch > 0 && !f.direct && f.glitchRefs < MAX_GLITCH_REFS + 2 * f.escalations) {
                f.glitchRefs++;
                const pt = f.view.pointAt(st.gx + 0.5 - f.W / 2, st.gy + 0.5 - f.H / 2, f.minDim);
                this.setStatus({ phase: "fixing glitches" });
                const ref = await this.computeRef(pt, f.maxIter, f);
                if (f.stale) return;
                if (!ref) break;
                f.refs.push(ref);
                this.queueTiles(f, st.glitchTiles, [0], "glitch", ref);
                await this.drain(f);
                if (f.stale) return;
                continue;
            }
            if (this.wantsDeeper(f, st)) {
                if (!(await this.deepen(f))) break;
                if (f.stale) return;
                this.queueTiles(f, st.unresolvedTiles, [0], "maxiter", f.primary);
                await this.drain(f);
                if (f.stale) return;
                continue;
            }
            break;
        }

        f.done = true;
        f.ms = performance.now() - f.t0;
        if (this.settings.autoIter) this.auto = { iter: f.maxIter, zoomLog2: f.view.zoomLog2 };
        this.setStatus({ phase: "done", progress: 1 });
        this.hooks.onFrameDone?.(f);
    }

    wantsDeeper(f, st) {
        return this.settings.autoIter && st.unresolved > st.total * 0.0005 &&
            f.escalations < MAX_ESCALATIONS && f.maxIter < ITER_CAP;
    }

    // Double the iteration limit (and extend the reference). False if the
    // reference could not be extended.
    async deepen(f) {
        f.escalations++;
        f.maxIter = Math.min(ITER_CAP, f.maxIter * 2);
        this.setStatus({ phase: "deepening" });
        if (f.direct) return true;
        const ref = await this.ensureLength(f.primary, f.maxIter, f);
        if (f.stale || !ref) return false;
        f.primary = ref;
        return true;
    }

    // Glow coloring maps the frame's escape times to 0..1: from just below
    // the fastest escaping pixel up to the 99.95th percentile. Matches the
    // original at the home view (escape time / 200) and its "normalize"
    // button when zoomed in.
    updateRange(f) {
        const nu = f.slot.nu;
        const step = Math.max(1, Math.floor(nu.length / 100000));
        const vals = [];
        for (let p = 0; p < nu.length; p += step) if (nu[p] >= 0) vals.push(nu[p]);
        if (vals.length < 16) return;
        const a = Float32Array.from(vals).sort();
        const lo = a[0] - 1, hi = a[Math.floor(a.length * 0.9995)];
        this.colorizer.lo = lo;
        this.colorizer.range = Math.max(4, hi - lo);
        this.paintRect(f, 0, 0, f.W, f.H);
        this.requestDraw();
    }

    allTiles(f) {
        const tiles = [];
        for (let y = 0; y < f.ty; y++) for (let x = 0; x < f.tx; x++) tiles.push(y * f.tx + x);
        const cx = f.tx / 2, cy = f.ty / 2;
        const d = (t) => ((t % f.tx) + 0.5 - cx) ** 2 + (((t / f.tx) | 0) + 0.5 - cy) ** 2;
        return tiles.sort((a, b) => d(a) - d(b));
    }

    // Pixel offset of a reference from the frame center (screen convention).
    refOffset(f, ref) {
        if (!ref) return { ox: 0, oy: 0 };
        let o = f.refOffsets.get(ref.id);
        if (!o) {
            o = f.view.offsetOf(ref, f.minDim);
            f.refOffsets.set(ref.id, o);
        }
        return o;
    }

    // Task for the rect (x0, y0, tw, th) sampled every 2^level pixels.
    task(f, ref, x0, y0, tw, th, level, mode) {
        const r = this.refOffset(f, ref);
        const c = f.direct ? f.view.centerDouble() : { x: 0, y: 0 };
        // largest |dc| any pixel of this frame has relative to the reference
        const cMaxLog2 = ref ? Math.log2(Math.hypot(f.W, f.H) + Math.hypot(r.ox, r.oy) + 2) + f.pxLog2 : null;
        const step = 1 << level;
        return {
            gen: f.gen, x0, y0, tw, th, level, mode,
            refId: ref ? ref.id : null, refX: c.x, refY: c.y,
            w: Math.ceil(tw / step), h: Math.ceil(th / step),
            // engine wants offsets from the reference with imaginary up
            ox: x0 + 0.5 - f.W / 2 - r.ox,
            oy: -(y0 + 0.5 - f.H / 2 - r.oy),
            sx: step, sy: -step,
            pm: f.pm, pe: f.pe, maxIter: f.maxIter, cMaxLog2,
        };
    }

    queueTiles(f, tiles, levels, mode, ref) {
        for (const level of levels) {
            for (const t of tiles) {
                const x0 = (t % f.tx) * TILE;
                const y0 = ((t / f.tx) | 0) * TILE;
                f.queue.push(this.task(f, ref, x0, y0, Math.min(TILE, f.W - x0), Math.min(TILE, f.H - y0), level, mode));
            }
        }
        f.tasksTotal = f.queue.length;
        this.dispatch();
    }

    // Full-resolution pass as full-width strips, in order from the top.
    queueScan(f, ref) {
        const S = Math.max(4, Math.floor(f.H / 64));
        f.scanStrip = S;
        f.scanY = 0;
        for (let y0 = 0; y0 < f.H; y0 += S) {
            f.queue.push(this.task(f, ref, 0, y0, f.W, Math.min(S, f.H - y0), 0, "scan"));
        }
        f.tasksTotal = f.queue.length;
        this.drawScanline(f);
        this.dispatch();
    }

    drawScanline(f) {
        if (f.scanY >= f.H) return;
        const ctx = f.slot.ctx;
        ctx.fillStyle = this.colorizer.settings.color;
        ctx.fillRect(0, f.scanY, f.W, Math.min(f.scanStrip, f.H - f.scanY));
    }

    // Reveal finished strips in order; the band moves to the next one.
    revealScan(f, t) {
        f.scanDone.set(t.y0, t);
        while (f.scanDone.has(f.scanY)) {
            const s = f.scanDone.get(f.scanY);
            f.scanDone.delete(f.scanY);
            f.slot.ctx.clearRect(0, s.y0, f.W, s.th);
            this.paintRect(f, 0, s.y0, f.W, s.th);
            f.scanY += s.th;
        }
        this.drawScanline(f);
    }

    dispatch() {
        const f = this.frame;
        while (f && this.idle.length && f.qhead < f.queue.length) {
            const task = f.queue[f.qhead++];
            const w = this.idle.pop();
            if (task.refId != null && !w.refs.has(task.refId)) {
                const ref = this.refs.get(task.refId);
                w.postMessage({ type: "setRef", id: ref.id, orbit: ref.orbit });
                w.refs.add(ref.id);
            }
            w.postMessage({ type: "tile", task });
            f.inflight++;
        }
        this.checkDrain(f);
    }

    drain(f) {
        return new Promise((resolve) => {
            f.drainResolve = resolve;
            this.checkDrain(f);
        });
    }

    checkDrain(f) {
        if (f && f.drainResolve && f.qhead >= f.queue.length && f.inflight === 0) {
            const r = f.drainResolve;
            f.drainResolve = null;
            r();
        }
    }

    onTileWorker(w, msg) {
        if (msg.type === "ready") {
            this.idle.push(w);
            this.dispatch();
            return;
        }
        if (msg.type !== "tile" && msg.type !== "tileFail") {
            if (msg.type === "fatal") this.fail(msg.message);
            return;
        }
        this.idle.push(w);
        const f = this.frame;
        if (f && msg.task.gen === f.gen) {
            f.inflight--;
            if (msg.type === "tile") this.integrate(f, msg.task, msg.nu, msg.lde);
            else this.fail(msg.message);
            this.status.progress = f.qhead / Math.max(1, f.tasksTotal);
        }
        this.dispatch();
    }

    // Merge tile samples into the frame buffers and repaint that rect.
    integrate(f, t, nu, lde) {
        const { W } = f;
        const fnu = f.slot.nu, flde = f.slot.lde;
        const step = 1 << t.level;
        const only = t.mode === "glitch" ? NU_GLITCH : t.mode === "maxiter" ? NU_MAXITER : null;
        for (let j = 0; j < t.h; j++) {
            const y0 = t.y0 + j * step;
            const y1 = Math.min(t.y0 + t.th, y0 + step);
            for (let i = 0; i < t.w; i++) {
                const v = nu[j * t.w + i], d = lde[j * t.w + i];
                const x0 = t.x0 + i * step;
                const x1 = Math.min(t.x0 + t.tw, x0 + step);
                for (let y = y0; y < y1; y++) {
                    for (let x = x0, p = y * W + x0; x < x1; x++, p++) {
                        if (only !== null && fnu[p] !== only) continue;
                        fnu[p] = v;
                        flde[p] = d;
                    }
                }
            }
        }
        if (t.mode === "scan") this.revealScan(f, t);
        else this.paintRect(f, t.x0, t.y0, t.tw, t.th);
        this.requestDraw();
    }

    // Color a rect of the frame. Unknown pixels (NaN, glitch) are left
    // transparent so the reprojected old image shows through.
    paintRect(f, x, y, w, h) {
        if (this.tmp.width < w || this.tmp.height < h) {
            this.tmp.width = Math.max(this.tmp.width, w);
            this.tmp.height = Math.max(this.tmp.height, h);
        }
        const img = this.tmpCtx.createImageData(w, h);
        this.colorizer.paint(f.slot.nu, f.slot.lde, f.W, x, y, w, h, img.data);
        this.tmpCtx.putImageData(img, 0, 0);
        f.slot.ctx.drawImage(this.tmp, 0, 0, w, h, x, y, w, h);
    }

    scan(f) {
        const { W, H, tx } = f;
        const nu = f.slot.nu;
        let unresolved = 0, glitch = 0, sx = 0, sy = 0;
        const glitchTiles = new Set(), unresolvedTiles = new Set();
        for (let y = 0, p = 0; y < H; y++) {
            const row = ((y / TILE) | 0) * tx;
            for (let x = 0; x < W; x++, p++) {
                const v = nu[p];
                if (v === NU_MAXITER) {
                    unresolved++;
                    unresolvedTiles.add(row + ((x / TILE) | 0));
                } else if (v === NU_GLITCH) {
                    glitch++;
                    sx += x;
                    sy += y;
                    glitchTiles.add(row + ((x / TILE) | 0));
                }
            }
        }
        // new reference: the glitched pixel nearest the glitches' centroid
        let gx = 0, gy = 0;
        if (glitch) {
            const cx = sx / glitch, cy = sy / glitch;
            let best = Infinity;
            for (const t of glitchTiles) {
                const x0 = (t % tx) * TILE, y0 = ((t / tx) | 0) * TILE;
                for (let y = y0; y < Math.min(H, y0 + TILE); y++) {
                    for (let x = x0; x < Math.min(W, x0 + TILE); x++) {
                        if (nu[y * W + x] !== NU_GLITCH) continue;
                        const d = (x - cx) ** 2 + (y - cy) ** 2;
                        if (d < best) {
                            best = d;
                            gx = x;
                            gy = y;
                        }
                    }
                }
            }
        }
        return { total: W * H, unresolved, glitch, gx, gy, glitchTiles: [...glitchTiles], unresolvedTiles: [...unresolvedTiles] };
    }

    // ------------------------------------------------------------------
    // reference orbits

    refUsable(ref, f) {
        if (ref.failed) return false;
        if (ref.P < -f.pe + 48) return false;
        const o = f.view.offsetOf(ref, f.minDim);
        const lim = 2 * Math.max(f.W, f.H);
        return Math.abs(o.ox) < lim && Math.abs(o.oy) < lim;
    }

    async primaryRefFor(f, prev) {
        const cand = this.primary;
        if (cand && this.refUsable(cand, f)) {
            const ref = cand.pending ? await cand.promise : cand;
            if (f.stale) return null;
            if (ref && this.refUsable(ref, f)) return this.ensureLength(ref, f.maxIter, f);
        }
        const ref = this.computeRef(this.pickRefPoint(f, prev), f.maxIter, f, true);
        return ref;
    }

    // Deepest point of the previous image inside the new view (interior
    // points first, nearest the center); falls back to the view center.
    pickRefPoint(f, prev) {
        const center = { x: f.view.cx, y: f.view.cy, P: f.view.P };
        if (!prev || !prev.slot.nu) return center;
        const [a, , , , e, g] = this.warp(prev, f.view);
        const nu = prev.slot.nu;
        let best = -Infinity, bx = -1, by = -1;
        const step = Math.max(4, Math.round(Math.min(f.W, f.H) / 64));
        for (let sy = step / 2; sy < f.H; sy += step) {
            for (let sx = step / 2; sx < f.W; sx += step) {
                const px = Math.floor((sx - e) / a), py = Math.floor((sy - g) / a);
                if (px < 0 || py < 0 || px >= prev.W || py >= prev.H) continue;
                const v = nu[py * prev.W + px];
                if (v !== v || v === NU_GLITCH) continue;
                const dist = (sx - f.W / 2) ** 2 + (sy - f.H / 2) ** 2;
                const score = v === NU_INTERIOR || v === NU_MAXITER ? 1e15 - dist : v - dist * 1e-9;
                if (score > best) {
                    best = score;
                    bx = px;
                    by = py;
                }
            }
        }
        if (bx < 0) return center;
        return prev.view.pointAt(bx + 0.5 - prev.W / 2, by + 0.5 - prev.H / 2, prev.minDim);
    }

    // Start computing an orbit at exact point `pt`. Resolves to the ref, or
    // null if superseded / failed.
    computeRef(pt, maxIter, f, primary = false) {
        if (this.refJob) {
            this.refJob.ref.failed = true;
            this.refJob.resolve(null);
            this.refJob = null;
        }
        const P = Math.max(pt.P, f.view.P);
        const ref = {
            id: this.nextRefId++,
            x: rescale(pt.x, pt.P, P), y: rescale(pt.y, pt.P, P), P,
            maxIter, orbit: null, len: 0, escaped: false, pending: true,
        };
        ref.promise = new Promise((resolve) => {
            this.refJob = { ref, resolve, f };
        });
        this.refs.set(ref.id, ref);
        if (primary) this.primary = ref;
        const n = P / 32 + 1;
        this.refWorker.postMessage({
            type: "ref", id: ref.id, maxIter,
            xLimbs: toLimbs(ref.x, n), yLimbs: toLimbs(ref.y, n),
        });
        this.refWorkerCurrent = ref.id;
        return ref.promise;
    }

    // Make sure a non-escaping reference is at least maxIter long.
    async ensureLength(ref, maxIter, f) {
        if (ref.escaped || ref.len - 1 >= maxIter) return ref;
        if (this.refWorkerCurrent !== ref.id || this.refJob) {
            return this.computeRef(ref, maxIter, f, ref === this.primary);
        }
        ref.pending = true;
        ref.maxIter = maxIter;
        ref.promise = new Promise((resolve) => {
            this.refJob = { ref, resolve, f };
        });
        this.refWorker.postMessage({ type: "refExtend", id: ref.id, maxIter });
        return ref.promise;
    }

    onRefWorker(msg) {
        const job = this.refJob;
        if (msg.type === "fatal") return this.fail(msg.message);
        if (msg.type === "ready" || !job || msg.id !== job.ref.id) return;
        const ref = job.ref;
        if (msg.type === "refProgress") {
            if (job.f === this.frame) this.setStatus({ progress: msg.index / ref.maxIter });
            return;
        }
        this.refJob = null;
        if (msg.type === "refFail") {
            ref.failed = true;
            if (msg.message === "not current") {
                // worker lost the state: start over from scratch
                job.resolve(this.computeRef(ref, ref.maxIter, job.f, ref === this.primary));
            } else {
                this.fail(`reference: ${msg.message}`);
                job.resolve(null);
            }
            return;
        }
        // refDone: (re)publish the orbit to tile workers
        for (const w of this.pool) {
            if (w.refs.delete(ref.id)) w.postMessage({ type: "dropRef", id: ref.id });
        }
        ref.orbit = msg.orbit;
        ref.len = msg.orbit.length / 2;
        ref.escaped = msg.escaped;
        ref.pending = false;
        job.resolve(ref);
    }

    // Forget references that neither the current frame nor the reusable
    // primary needs.
    gcRefs() {
        const keep = new Set();
        if (this.primary) keep.add(this.primary.id);
        if (this.refJob) keep.add(this.refJob.ref.id);
        for (const id of [...this.refs.keys()]) {
            if (keep.has(id)) continue;
            this.refs.delete(id);
            for (const w of this.pool) {
                if (w.refs.delete(id)) w.postMessage({ type: "dropRef", id });
            }
        }
    }
}
