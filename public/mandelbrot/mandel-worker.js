// public/mandelbrot/mandel-worker.js
//
// Renders one stage of the Mandelbrot view in row chunks (posting "scan",
// "partial" and "frame" messages as before), using the engine in
// mandel.wasm (built from engine/mandel.c):
//   - shallow zoom: plain double iteration per pixel
//   - deep zoom: one reference orbit in arbitrary precision, every pixel
//     iterated as a double-precision perturbation of it. Pixels the
//     reference cannot serve ("glitches") get extra references.
// In auto mode the iteration limit doubles while too many samples run out
// of iterations, and the color range follows the frame's escape times.
//
// The same script runs as helper workers (name "helper"): this worker
// computes the reference orbits and hands the pixel work to them, one per
// core. Without nested worker support it renders everything itself.

importScripts("bigfixed.js");

const IS_HELPER = self.name === "helper";

const NU_INTERIOR = -1;
const NU_GLITCH = -2;
const NU_MAXITER = -3;
const DIRECT_PE = -17; // pixels >= 2^-17: plain doubles are accurate enough
const BLA_EPS = 2 ** -48;
const ITER_CAP = 4000000;
const MAX_REFS = 12;
const MAX_ESCALATIONS = 6;
const UNRESOLVED_LIMIT = 0.0005; // fraction of samples allowed to hit maxIter
const DEEPEN_GAIN = 0.002; // a doubling must let this fraction escape to continue
const AA_EDGE = 2; // supersample pixels differing this much from a neighbour
const TARGET_CHUNK_MS = 40; // target for scan smoothness

let ex = null; // wasm exports
let outCap = 0;
let outNu = 0;
let outLde = 0;

function yieldNow() {
    return new Promise((r) => setTimeout(r, 0));
}

async function loadWasm() {
    const imports = { env: { emscripten_notify_memory_growth() { } } };
    let instance;
    try {
        ({ instance } = await WebAssembly.instantiateStreaming(fetch("mandel.wasm"), imports));
    } catch (_) {
        // e.g. server sends the wrong MIME type for .wasm
        const bytes = await (await fetch("mandel.wasm")).arrayBuffer();
        ({ instance } = await WebAssembly.instantiate(bytes, imports));
    }
    ex = instance.exports;
    if (ex._initialize) ex._initialize();
}

function ensureOut(count) {
    if (count <= outCap) return;
    if (outCap) {
        ex.wasm_free(outNu);
        ex.wasm_free(outLde);
    }
    outCap = count;
    outNu = ex.wasm_malloc(count * 4);
    outLde = ex.wasm_malloc(count * 4);
    if (!outNu || !outLde) throw new Error("out of memory (tile)");
}

// ------------------ pixel tasks (helpers, or locally) ------------------

const taskRefs = new Map(); // ref id -> { ptr, len, bla, blaKey }

function storeRef(id, orbit) {
    dropStoredRef(id);
    const ptr = ex.wasm_malloc(orbit.byteLength);
    if (!ptr) throw new Error("out of memory (reference copy)");
    new Float64Array(ex.memory.buffer, ptr, orbit.length).set(orbit);
    taskRefs.set(id, { ptr, len: orbit.length / 2, bla: 0, blaKey: null });
}

function dropStoredRef(id) {
    const r = taskRefs.get(id);
    if (!r) return;
    if (r.bla) ex.bla_free(r.bla);
    ex.wasm_free(r.ptr);
    taskRefs.delete(id);
}

// A task renders either a grid (w*h samples, the first at (ox, oy), spaced
// (sx, sy)) or a list of points (pts = [ox0, oy0, ox1, oy1, ...]). Offsets
// are device pixels from the frame center. Returns smooth iteration counts
// (or NU_* markers).
function runTask(t) {
    const r = t.refId != null ? taskRefs.get(t.refId) : null;
    if (t.refId != null && !r) throw new Error(`unknown reference ${t.refId}`);
    let bla = 0;
    if (r) {
        if (r.blaKey !== t.blaKey) {
            if (r.bla) ex.bla_free(r.bla);
            r.bla = ex.bla_build(r.ptr, r.len, 2 ** t.blaKey, BLA_EPS);
            r.blaKey = t.blaKey;
        }
        bla = r.bla;
    }
    const tile = (w, h, ox, oy, sx, sy) => {
        if (r) {
            ex.render_tile(r.ptr, r.len, bla, 0, 0, w, h, ox - t.refOx, oy - t.refOy, sx, sy,
                t.pm, t.pe, t.maxIter, outNu, outLde);
        } else {
            ex.render_tile(0, 0, 0, t.centerX, t.centerY, w, h, ox, oy, sx, sy,
                t.pm, t.pe, t.maxIter, outNu, outLde);
        }
    };
    if (t.pts) {
        const n = t.pts.length / 2;
        const out = new Float32Array(n);
        ensureOut(1);
        for (let k = 0; k < n; k++) {
            tile(1, 1, t.pts[2 * k], t.pts[2 * k + 1], 1, 1);
            out[k] = new Float32Array(ex.memory.buffer, outNu, 1)[0];
        }
        return out;
    }
    ensureOut(t.w * t.h);
    tile(t.w, t.h, t.ox, t.oy, t.sx, t.sy);
    return new Float32Array(ex.memory.buffer, outNu, t.w * t.h).slice();
}

if (IS_HELPER) {
    const ready = loadWasm();
    self.onmessage = async (e) => {
        await ready;
        const msg = e.data;
        if (msg.type === "setRef") {
            storeRef(msg.id, msg.orbit);
        } else if (msg.type === "dropRef") {
            dropStoredRef(msg.id);
        } else if (msg.type === "task") {
            try {
                const nu = runTask(msg.task);
                postMessage({ type: "done", taskId: msg.task.taskId, nu }, [nu.buffer]);
            } catch (err) {
                postMessage({ type: "done", taskId: msg.task.taskId, nu: null, error: String((err && err.message) || err) });
            }
        }
    };
} else {
    loadWasm().then(
        () => {
            initPool();
            postMessage({ type: "ready" });
        },
        (err) => postMessage({ type: "error", message: "engine: " + String((err && err.message) || err) }),
    );
}

// ------------------ helper pool ------------------

let pool = []; // { w, busy, refs: Set }
const taskQueue = [];
const pendingTasks = new Map(); // taskId -> { resolve, reject }
let nextTaskId = 1;

function initPool() {
    if (typeof Worker === "undefined") return; // render locally
    const n = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 1));
    try {
        for (let i = 0; i < n; i++) {
            const h = { w: new Worker("mandel-worker.js", { name: "helper" }), busy: false, refs: new Set() };
            h.w.onmessage = (e) => {
                const msg = e.data;
                h.busy = false;
                const p = pendingTasks.get(msg.taskId);
                pendingTasks.delete(msg.taskId);
                if (p) {
                    if (msg.nu) p.resolve(msg.nu);
                    else p.reject(new Error(msg.error || "helper failed"));
                }
                pump();
            };
            pool.push(h);
        }
    } catch (_) {
        pool.forEach((h) => h.w.terminate());
        pool = [];
    }
}

function submit(task) {
    if (!pool.length) return Promise.resolve().then(() => runTask(task));
    return new Promise((resolve, reject) => {
        task.taskId = nextTaskId++;
        pendingTasks.set(task.taskId, { resolve, reject });
        taskQueue.push(task);
        pump();
    });
}

function pump() {
    for (const h of pool) {
        if (h.busy || !taskQueue.length) continue;
        const t = taskQueue.shift();
        if (t.refId != null && !h.refs.has(t.refId)) {
            h.w.postMessage({ type: "setRef", id: t.refId, orbit: allRefs.get(t.refId).orbit });
            h.refs.add(t.refId);
        }
        h.busy = true;
        h.w.postMessage({ type: "task", task: t });
    }
}

// Drop pixel work not yet handed out (the job it was for got cancelled).
function purgeQueue() {
    for (const t of taskQueue.splice(0)) {
        const p = pendingTasks.get(t.taskId);
        pendingTasks.delete(t.taskId);
        if (p) p.resolve(new Float32Array(0));
    }
}

// ------------------ reference orbits ------------------

const allRefs = new Map(); // id -> ref
let nextRefId = 1;
let refSet = null; // reference orbits of the current view: { key, refs }

function freeRef(r) {
    allRefs.delete(r.id);
    if (pool.length) {
        for (const h of pool) {
            if (h.refs.delete(r.id)) h.w.postMessage({ type: "dropRef", id: r.id });
        }
    } else {
        dropStoredRef(r.id);
    }
}

// Orbit at exact point (x, y); (ox, oy) is its offset from the frame center
// in device pixels. Resolves to null if the job got cancelled.
async function computeRef(job, x, y, ox, oy) {
    const n = job.P / 32 + 1;
    const p = ex.ref_begin(n);
    if (!p) throw new Error("out of memory (reference)");
    const mem = new Uint32Array(ex.memory.buffer, p, 2 * n);
    mem.set(toLimbs(x, n), 0);
    mem.set(toLimbs(y, n), n);
    const ptr = ex.wasm_malloc((job.maxIter + 1) * 16);
    if (!ptr) throw new Error("out of memory (orbit)");
    let index = 0;
    let chunk = 1000;
    while (index < job.maxIter && !ex.ref_escaped()) {
        const t0 = performance.now();
        index = ex.ref_step(ptr, Math.min(job.maxIter, index + chunk));
        const dt = performance.now() - t0;
        chunk = Math.max(100, Math.round(chunk * Math.min(4, 30 / Math.max(dt, 1))));
        if (index < job.maxIter && !ex.ref_escaped()) {
            await yieldNow();
            if (job.cancelled) {
                ex.wasm_free(ptr);
                return null;
            }
        }
    }
    const len = index + 1;
    const orbit = new Float64Array(ex.memory.buffer, ptr, 2 * len).slice();
    ex.wasm_free(ptr);
    const ref = { id: nextRefId++, orbit, len, escaped: !!ex.ref_escaped(), x, y, ox, oy };
    allRefs.set(ref.id, ref);
    if (!pool.length) storeRef(ref.id, orbit);
    return ref;
}

// Make sure the view has a primary reference that is long enough for
// job.maxIter. References are kept between the stages of one view.
async function prepareRefs(job) {
    const key = viewKey(job);
    if (!refSet || refSet.key !== key) {
        if (refSet) refSet.refs.forEach(freeRef);
        refSet = { key, refs: [] };
    }
    const refs = refSet.refs;
    const tooShort = (r) => !r.escaped && r.len - 1 < job.maxIter;
    const primary = refs[0];
    if (primary && tooShort(primary)) {
        // iteration limit grew: redo the primary, forget others that are too short
        const redo = await computeRef(job, primary.x, primary.y, primary.ox, primary.oy);
        if (!redo) return false;
        refs.forEach((r) => tooShort(r) && freeRef(r));
        refSet.refs = [redo, ...refs.filter((r) => !tooShort(r))];
    }
    if (!refSet.refs.length) {
        const ref = await computeRef(job, job.cx, job.cy, 0, 0);
        if (!ref) return false;
        refSet.refs.push(ref);
    }
    // the longest orbit serves the most pixels
    refSet.refs.sort((a, b) => b.len - a.len);
    return true;
}

function viewKey(job) {
    return `${job.P}:${job.cx}:${job.cy}:${job.pxLog2}:${job.fbW}x${job.fbH}`;
}

// ------------------ sampling ------------------

function taskFor(job, ref, extra) {
    const t = {
        refId: null, refOx: 0, refOy: 0, blaKey: null,
        centerX: job.centerX || 0, centerY: job.centerY || 0,
        pm: job.pm, pe: job.pe, maxIter: job.maxIter,
        ...extra,
    };
    if (!job.direct && ref) {
        t.refId = ref.id;
        t.refOx = ref.ox;
        t.refOy = ref.oy;
        // BLA table valid for the largest |dc| any pixel has to this reference
        t.blaKey = Math.ceil(Math.log2(Math.hypot(job.fbW, job.fbH) + Math.hypot(ref.ox, ref.oy) + 2) + job.pxLog2);
    }
    return t;
}

function primaryRef(job) {
    return job.direct ? null : refSet.refs[0];
}

// cols*rows grid of samples, split across the helpers by rows.
async function renderGrid(job, ref, cols, rows, ox, oy, step) {
    const parts = Math.max(1, Math.min(rows, pool.length * 2));
    const per = Math.ceil(rows / parts);
    const jobs = [];
    for (let r0 = 0; r0 < rows; r0 += per) {
        const h = Math.min(per, rows - r0);
        jobs.push(submit(taskFor(job, ref, { w: cols, h, ox, oy: oy + r0 * step, sx: step, sy: step })));
    }
    const res = await Promise.all(jobs);
    const nu = new Float32Array(cols * rows);
    let o = 0;
    for (const part of res) {
        nu.set(part, o);
        o += part.length;
    }
    return nu;
}

// Samples at a list of offsets, split across the helpers.
async function renderPoints(job, ref, pts) {
    const n = pts.length / 2;
    if (!n) return new Float32Array(0);
    const parts = Math.max(1, Math.min(Math.ceil(n / 64), pool.length * 2));
    const per = Math.ceil(n / parts);
    const jobs = [];
    for (let k = 0; k < n; k += per) {
        jobs.push(submit(taskFor(job, ref, { pts: pts.slice(2 * k, 2 * Math.min(n, k + per)) })));
    }
    const res = await Promise.all(jobs);
    const nu = new Float32Array(n);
    let o = 0;
    for (const part of res) {
        nu.set(part, o);
        o += part.length;
    }
    return nu;
}

function pointsOf(indices, offsetOf) {
    const pts = new Float64Array(indices.length * 2);
    indices.forEach((k, i) => {
        const [ox, oy] = offsetOf(k);
        pts[2 * i] = ox;
        pts[2 * i + 1] = oy;
    });
    return pts;
}

// Re-render glitched samples with the other references, adding new ones
// (at a glitched sample) as needed. offsetOf(k) -> [ox, oy]. False if
// the job got cancelled.
async function fixGlitches(job, nu, offsetOf) {
    if (job.direct) return true;
    let tried = 1; // refs[0] rendered everything already
    for (;;) {
        const refs = refSet.refs;
        const glitched = [];
        for (let k = 0; k < nu.length; k++) if (nu[k] === NU_GLITCH) glitched.push(k);
        if (!glitched.length) return true;
        let ref;
        if (tried < refs.length) {
            ref = refs[tried++];
        } else {
            if (refs.length >= MAX_REFS) return true; // shown as interior
            const [ox, oy] = offsetOf(glitched[glitched.length >> 1]);
            const bits = job.pxLog2 + job.P;
            ref = await computeRef(job, job.cx + doubleToFixed(ox, bits), job.cy + doubleToFixed(oy, bits), ox, oy);
            if (!ref) return false;
            refs.push(ref);
            tried = refs.length;
        }
        const res = await renderPoints(job, ref, pointsOf(glitched, offsetOf));
        if (job.cancelled) return false;
        glitched.forEach((k, i) => (nu[k] = res[i]));
    }
}

// Escape time -> brightness 0..1. Interior, unresolved and unfixable
// samples count as interior.
function sampleValue(job, v) {
    if (!(v >= 0)) return job.fillInterior ? 1 : 0;
    const t = (v - job.lo) / job.range;
    return t <= 0 ? 0 : t >= 1 ? 1 : t;
}

// Write pixel rows [y0, y1) of `gray` from block samples starting at sample row srow0.
function paintRows(job, g, nu, srow0, y0, y1, gray) {
    const W = job.fbW;
    for (let y = y0; y < y1; y++) {
        const r = ((y / g.block) | 0) - srow0;
        let prevK = -1;
        let val = 0;
        for (let x = 0; x < W; x++) {
            const k = r * g.cols + ((x / g.block) | 0);
            if (k !== prevK) {
                val = (sampleValue(job, nu[k]) * 255 + 0.5) | 0;
                prevK = k;
            }
            gray[y * W + x] = val;
        }
    }
}

// Glow coloring maps escape times to 0..1 from just below the fastest
// escaping sample up to the 99.95th percentile (an automatic "normalize").
function updateRange(job, nu) {
    const step = Math.max(1, Math.floor(nu.length / 100000));
    const vals = [];
    for (let k = 0; k < nu.length; k += step) if (nu[k] >= 0) vals.push(nu[k]);
    if (vals.length < 16) return false;
    const a = Float32Array.from(vals).sort();
    const lo = a[0] - 1;
    const hi = a[Math.floor(a.length * 0.9995)];
    job.lo = lo;
    job.range = Math.max(4, hi - lo);
    return true;
}

// Full resolution result of the current view, for the supersampling stage.
let lastFull = null; // { key, gray }
// Samples of the current view's block preview: { key, nu, cols, rows, block }
let lastBlock = null;

// Inside the set every pixel costs the full iteration budget (or a slow
// interior proof). Where a preview sample and all 8 around it are proven
// interior, the pixels in between are interior too: skip them.
function interiorTest(job) {
    const b = lastBlock;
    if (!b || b.key !== viewKey(job)) return null;
    const W = job.fbW, H = job.fbH;
    return (ox, oy) => {
        const i = Math.floor((ox + W / 2) / b.block);
        const j = Math.floor((oy + H / 2) / b.block);
        if (i < 1 || j < 1 || i >= b.cols - 1 || j >= b.rows - 1) return false;
        for (let dj = -1; dj <= 1; dj++) {
            const row = (j + dj) * b.cols;
            for (let di = -1; di <= 1; di++) if (b.nu[row + i + di] !== NU_INTERIOR) return false;
        }
        return true;
    };
}

// Samples at `pts`, with known interior ones filled in without rendering.
async function renderPointsSkipping(job, pts, isInterior) {
    const n = pts.length / 2;
    if (!isInterior) return renderPoints(job, primaryRef(job), pts);
    const nu = new Float32Array(n);
    const todo = [];
    for (let k = 0; k < n; k++) {
        if (isInterior(pts[2 * k], pts[2 * k + 1])) nu[k] = NU_INTERIOR;
        else todo.push(k);
    }
    const sub = new Float64Array(todo.length * 2);
    todo.forEach((k, i) => {
        sub[2 * i] = pts[2 * k];
        sub[2 * i + 1] = pts[2 * k + 1];
    });
    const res = await renderPoints(job, primaryRef(job), sub);
    if (res.length === todo.length) todo.forEach((k, i) => (nu[k] = res[i]));
    return nu;
}

function fullKey(job) {
    return `${viewKey(job)}:${job.lo}:${job.range}:${job.fillInterior}`;
}

// Pixels of rows [y0, y1) that differ from a neighbour: these get
// supersampled, flat areas keep their full resolution value.
function edgePixels(gray, W, H, y0, y1) {
    const out = [];
    for (let y = y0; y < y1; y++) {
        for (let x = 0; x < W; x++) {
            const p = y * W + x;
            const v = gray[p];
            let edge = false;
            for (let dy = -1; dy <= 1 && !edge; dy++) {
                const yy = y + dy;
                if (yy < 0 || yy >= H) continue;
                for (let dx = -1; dx <= 1; dx++) {
                    const xx = x + dx;
                    if (xx < 0 || xx >= W) continue;
                    if (Math.abs(gray[yy * W + xx] - v) > AA_EDGE) {
                        edge = true;
                        break;
                    }
                }
            }
            if (edge) out.push(p);
        }
    }
    return out;
}

// ------------------ jobs ------------------

// Render rows [y0, y1) into `gray`. Block stages also store their samples in
// nuAll. Returns false if cancelled.
async function renderRows(job, g, y0, y1, gray, nuAll) {
    const W = job.fbW;
    const H = job.fbH;
    const isInterior = interiorTest(job);
    if (g.spd === 1 && g.block === 1 && isInterior) {
        // full resolution, skipping the known interior
        const pts = new Float64Array((y1 - y0) * W * 2);
        let o = 0;
        for (let y = y0; y < y1; y++) {
            for (let x = 0; x < W; x++) {
                pts[o++] = x + 0.5 - W / 2;
                pts[o++] = y + 0.5 - H / 2;
            }
        }
        const nu = await renderPointsSkipping(job, pts, isInterior);
        if (job.cancelled) return false;
        const ok = await fixGlitches(job, nu, (k) => [pts[2 * k], pts[2 * k + 1]]);
        if (!ok || job.cancelled) return false;
        nuAll.set(nu, y0 * W);
        paintRows(job, g, nu, y0, y0, y1, gray);
        return true;
    }
    if (g.spd === 1) {
        const srow0 = y0 / g.block;
        const srows = Math.ceil((y1 - y0) / g.block);
        const ox = g.block / 2 - W / 2;
        const oy = g.block / 2 - H / 2 + srow0 * g.block;
        const nu = await renderGrid(job, primaryRef(job), g.cols, srows, ox, oy, g.block);
        if (job.cancelled) return false;
        const ok = await fixGlitches(job, nu, (k) => [ox + (k % g.cols) * g.block, oy + ((k / g.cols) | 0) * g.block]);
        if (!ok || job.cancelled) return false;
        nuAll.set(nu, srow0 * g.cols);
        paintRows(job, g, nu, srow0, y0, y1, gray);
        return true;
    }

    // supersampling: spd^2 samples per pixel, only where the full
    // resolution image has edges (all pixels if there is none)
    const spd = g.spd;
    const prev = lastFull && lastFull.key === fullKey(job) ? lastFull.gray : null;
    let pixels;
    if (prev) {
        pixels = edgePixels(prev, W, H, y0, y1);
        for (let p = y0 * W; p < y1 * W; p++) gray[p] = prev[p];
    } else {
        pixels = [];
        for (let p = y0 * W; p < y1 * W; p++) pixels.push(p);
    }
    const ns = spd * spd;
    const pts = new Float64Array(pixels.length * ns * 2);
    let o = 0;
    for (const p of pixels) {
        const x = p % W;
        const y = (p / W) | 0;
        for (let sy = 0; sy < spd; sy++) {
            for (let sx = 0; sx < spd; sx++) {
                pts[o++] = x + (sx + 0.5) / spd - W / 2;
                pts[o++] = y + (sy + 0.5) / spd - H / 2;
            }
        }
    }
    const nu = await renderPointsSkipping(job, pts, isInterior);
    if (job.cancelled) return false;
    const ok = await fixGlitches(job, nu, (k) => [pts[2 * k], pts[2 * k + 1]]);
    if (!ok || job.cancelled) return false;
    pixels.forEach((p, i) => {
        let sum = 0;
        for (let s = 0; s < ns; s++) sum += sampleValue(job, nu[i * ns + s]);
        gray[p] = ((sum / ns) * 255 + 0.5) | 0;
    });
    return true;
}

async function runJob(job) {
    const W = job.fbW;
    const H = job.fbH;
    job.pe = Math.floor(job.pxLog2);
    job.pm = 2 ** (job.pxLog2 - job.pe);
    job.direct = job.pe >= DIRECT_PE;
    if (job.direct) {
        job.centerX = fixedToDouble(job.cx, job.P);
        job.centerY = fixedToDouble(job.cy, job.P);
    } else if (!(await prepareRefs(job))) {
        return;
    }

    // one sample per block (scale >= 1) or spd^2 samples per pixel
    const block = job.scale >= 1 ? Math.max(1, Math.round(job.scale)) : 1;
    const spd = job.scale >= 1 ? 1 : Math.min(8, Math.max(1, Math.round(1 / job.scale)));
    const g = { block, spd, cols: Math.ceil(W / block) };
    // samples of a block stage, kept to deepen and to set the color range
    const nuAll = spd === 1 ? new Float32Array(g.cols * Math.ceil(H / block)) : null;
    const offsetAll = (k) => [block / 2 - W / 2 + (k % g.cols) * block, block / 2 - H / 2 + ((k / g.cols) | 0) * block];
    const gray = new Uint8Array(W * H);

    let rowsPerChunk = Math.max(4, Math.floor(H / 64));
    let y0 = 0;
    while (y0 < H) {
        rowsPerChunk = Math.max(block, Math.ceil(rowsPerChunk / block) * block);
        const y1 = Math.min(H, y0 + rowsPerChunk);

        // tell the main thread which rows come next (drawn as the scanline)
        if (y1 < H) {
            postMessage({ type: "scan", jobId: job.jobId, fbW: W, fbH: H, yStart: y1, yEnd: Math.min(H, y1 + rowsPerChunk) });
        }

        const t0 = performance.now();
        if (!(await renderRows(job, g, y0, y1, gray, nuAll))) return;
        const elapsed = performance.now() - t0;

        const band = gray.slice(y0 * W, y1 * W);
        postMessage({ type: "partial", jobId: job.jobId, fbW: W, fbH: H, gray: band, yStart: y0, yEnd: y1 }, [band.buffer]);

        // adapt chunk size to hit TARGET_CHUNK_MS
        if (elapsed < TARGET_CHUNK_MS * 0.7) rowsPerChunk = Math.min(H, rowsPerChunk * 2);
        else if (elapsed > TARGET_CHUNK_MS * 1.3) rowsPerChunk = Math.max(1, Math.floor(rowsPerChunk / 2));

        y0 = y1;
        await yieldNow();
        if (job.cancelled) return;
    }

    let repaint = false;
    if (nuAll && job.auto) {
        // deepen while too many samples ran out of iterations
        for (let esc = 0; esc < MAX_ESCALATIONS && job.maxIter < ITER_CAP; esc++) {
            const unresolved = [];
            for (let k = 0; k < nuAll.length; k++) if (nuAll[k] === NU_MAXITER) unresolved.push(k);
            if (unresolved.length <= nuAll.length * UNRESOLVED_LIMIT) break;
            job.maxIter = Math.min(ITER_CAP, job.maxIter * 2);
            postMessage({ type: "deepen", jobId: job.jobId, maxIter: job.maxIter });
            if (!job.direct && !(await prepareRefs(job))) return;
            const res = await renderPoints(job, primaryRef(job), pointsOf(unresolved, offsetAll));
            if (job.cancelled) return;
            unresolved.forEach((k, i) => (nuAll[k] = res[i]));
            if (!(await fixGlitches(job, nuAll, offsetAll))) return;
            repaint = true;
            // Stop once doubling hardly lets anything escape: what is left is
            // (unproven) interior, more iterations would only cost time.
            // Unless nothing escaped at all yet (deep views need a lot).
            let escaped = 0;
            for (const k of unresolved) if (nuAll[k] >= 0) escaped++;
            const anyEscaped = escaped > 0 || nuAll.some((v) => v >= 0);
            if (anyEscaped && escaped <= nuAll.length * DEEPEN_GAIN) break;
        }
    }
    if (nuAll && job.computeRange && updateRange(job, nuAll)) repaint = true;
    if (repaint) paintRows(job, g, nuAll, 0, 0, H, gray);
    if (block === 1 && spd === 1) lastFull = { key: fullKey(job), gray: gray.slice() };
    if (block > 1) lastBlock = { key: viewKey(job), nu: nuAll, cols: g.cols, rows: Math.ceil(H / block), block };

    postMessage({
        type: "frame", jobId: job.jobId, fbW: W, fbH: H, gray,
        maxIter: job.maxIter, lo: job.lo, range: job.range,
    }, [gray.buffer]);
}

let runningJob = null;
let queuedJob = null;

async function startJob(job) {
    runningJob = job;
    try {
        await runJob(job);
    } catch (err) {
        postMessage({ type: "error", jobId: job.jobId, message: String((err && err.message) || err) });
    }
    runningJob = null;
    if (queuedJob) {
        const next = queuedJob;
        queuedJob = null;
        startJob(next);
    }
}

if (!IS_HELPER) {
    self.onmessage = function (e) {
        const msg = e.data;
        if (!ex) return;

        if (msg.type === "render") {
            const job = { ...msg, maxIter: Math.max(1, Math.min(ITER_CAP, msg.maxIter | 0)), cancelled: false };
            if (runningJob) {
                runningJob.cancelled = true;
                purgeQueue();
                queuedJob = job;
            } else {
                startJob(job);
            }
        } else if (msg.type === "cancel") {
            if (runningJob && runningJob.jobId === msg.jobId) {
                runningJob.cancelled = true;
                purgeQueue();
            }
        }
    };
}
