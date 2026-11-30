// Thin wrapper around the standalone WASM engine (engine/mandel.c).

const TILE_MIN = 64 * 64; // initial output buffer size in pixels (grows)
const REF_CHUNK_MS = 30;
// BLA accuracy: relative size of the neglected dz^2 term. Must sit near
// double precision: later iterations amplify any error (2^-32 already gives
// visibly wrong pixels in the seahorse valley, see tests).
export const BLA_EPS = 2 ** -48;

export async function createEngine(source) {
    const imports = { env: { emscripten_notify_memory_growth() {} } };
    let instance;
    if (source instanceof Uint8Array || source instanceof ArrayBuffer) {
        ({ instance } = await WebAssembly.instantiate(source, imports));
    } else {
        try {
            ({ instance } = await WebAssembly.instantiateStreaming(fetch(source), imports));
        } catch (_) {
            // e.g. server sends the wrong MIME type for .wasm
            const bytes = await (await fetch(source)).arrayBuffer();
            ({ instance } = await WebAssembly.instantiate(bytes, imports));
        }
    }
    return new Engine(instance.exports);
}

export class Engine {
    constructor(ex) {
        this.ex = ex;
        ex._initialize?.();
        this.outCap = 0;
        this.ensureOut(TILE_MIN);
        this.refs = new Map(); // id -> { ptr, len }
        this.orbit = null; // reference orbit being computed: { ptr, cap, index }
    }

    ensureOut(count) {
        if (count <= this.outCap) return;
        if (this.outCap) {
            this.ex.wasm_free(this.outNu);
            this.ex.wasm_free(this.outLde);
        }
        this.outCap = count;
        this.outNu = this.ex.wasm_malloc(count * 4);
        this.outLde = this.ex.wasm_malloc(count * 4);
    }

    // Views must be recreated after every call that may grow memory.
    get buffer() {
        return this.ex.memory.buffer;
    }

    // ---------------- reference orbits ----------------

    // Start a new orbit at (xLimbs, yLimbs), see bigfixed.toLimbs.
    refBegin(xLimbs, yLimbs) {
        const n = xLimbs.length;
        const ptr = this.ex.ref_begin(n);
        if (!ptr) throw new Error("out of memory (reference)");
        const mem = new Uint32Array(this.buffer, ptr, 2 * n);
        mem.set(xLimbs, 0);
        mem.set(yLimbs, n);
        if (this.orbit) this.ex.wasm_free(this.orbit.ptr);
        this.orbit = { ptr: 0, cap: 0, index: 0 };
    }

    // Iterate the orbit up to `maxIter`, yielding between chunks so the
    // worker stays responsive. `shouldStop()` aborts; `onProgress(i)` reports.
    async refRun(maxIter, shouldStop, onProgress) {
        const o = this.orbit;
        if (o.cap < maxIter + 1) {
            const ptr = this.ex.wasm_malloc((maxIter + 1) * 16);
            if (!ptr) throw new Error("out of memory (orbit)");
            if (o.ptr) {
                new Float64Array(this.buffer, ptr, 2 * (o.index + 1)).set(
                    new Float64Array(this.buffer, o.ptr, 2 * (o.index + 1)),
                );
                this.ex.wasm_free(o.ptr);
            }
            o.ptr = ptr;
            o.cap = maxIter + 1;
        }
        let chunk = 1000;
        while (o.index < maxIter && !this.ex.ref_escaped()) {
            const t0 = performance.now();
            o.index = this.ex.ref_step(o.ptr, Math.min(maxIter, o.index + chunk));
            const dt = performance.now() - t0;
            chunk = Math.max(100, Math.round(chunk * Math.min(4, REF_CHUNK_MS / Math.max(dt, 1))));
            if (o.index < maxIter && !this.ex.ref_escaped()) {
                onProgress?.(o.index);
                await new Promise((r) => setTimeout(r, 0));
                if (shouldStop?.()) return null;
            }
        }
        const len = o.index + 1;
        return {
            orbit: new Float64Array(this.buffer, o.ptr, 2 * len).slice(),
            escaped: !!this.ex.ref_escaped(),
        };
    }

    // ---------------- tiles ----------------

    setRef(id, orbit) {
        this.dropRef(id);
        const ptr = this.ex.wasm_malloc(orbit.byteLength);
        if (!ptr) throw new Error("out of memory (reference copy)");
        new Float64Array(this.buffer, ptr, orbit.length).set(orbit);
        this.refs.set(id, { ptr, len: orbit.length / 2 });
    }

    dropRef(id) {
        const r = this.refs.get(id);
        if (r) {
            if (r.bla) this.ex.bla_free(r.bla);
            this.ex.wasm_free(r.ptr);
            this.refs.delete(id);
        }
    }

    // BLA table for a reference, valid for |dc| <= 2^cMaxLog2. Rebuilt only
    // when that bound grows or shrinks by more than a factor 2^4.
    blaFor(r, cMaxLog2, eps) {
        const key = Math.ceil(cMaxLog2);
        if (r.bla && key <= r.blaKey && key > r.blaKey - 4 && r.blaEps === eps) return r.bla;
        if (r.bla) this.ex.bla_free(r.bla);
        r.bla = this.ex.bla_build(r.ptr, r.len, 2 ** key, eps);
        r.blaKey = key;
        r.blaEps = eps;
        return r.bla;
    }

    // See render_tile in mandel.c. `refId` null => direct double iteration
    // around (refX, refY). `cMaxLog2` (largest |dc| of the frame) enables BLA.
    renderTile(t) {
        const r = t.refId != null ? this.refs.get(t.refId) : null;
        if (t.refId != null && !r) throw new Error(`unknown reference ${t.refId}`);
        const count = t.w * t.h;
        this.ensureOut(count);
        const bla = r && t.cMaxLog2 != null ? this.blaFor(r, t.cMaxLog2, t.blaEps ?? BLA_EPS) : 0;
        this.ex.render_tile(
            r ? r.ptr : 0, r ? r.len : 0, bla, t.refX || 0, t.refY || 0,
            t.w, t.h, t.ox, t.oy, t.sx, t.sy, t.pm, t.pe, t.maxIter,
            this.outNu, this.outLde,
        );
        return {
            nu: new Float32Array(this.buffer, this.outNu, count).slice(),
            lde: new Float32Array(this.buffer, this.outLde, count).slice(),
        };
    }
}
