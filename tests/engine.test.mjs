// Engine accuracy tests: compares the WASM engine (direct + perturbation,
// including the extended-exponent deep path) against brute-force BigInt
// iteration of individual pixels.
//
//   nix develop --command node tests/engine.test.mjs

import { readFileSync } from "node:fs";
import { createEngine } from "../src/fractal/engine.js";
import { doubleToFixed, fixedToDouble, parseDecimal, toLimbs } from "../src/fractal/bigfixed.js";

const engine = await createEngine(readFileSync(new URL("../src/fractal/wasm/mandel.wasm", import.meta.url)));
let failures = 0;

function check(name, ok, detail = "") {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? "  " + detail : ""}`);
    if (!ok) failures++;
}

// Smooth iteration count of c = (cx, cy) / 2^P, iterated exactly in BigInt.
function truthNu(cx, cy, P, maxIter) {
    const Pn = BigInt(P);
    let x = 0n, y = 0n;
    for (let it = 0; it < maxIter; it++) {
        const dx = fixedToDouble(x, P), dy = fixedToDouble(y, P);
        const r2 = dx * dx + dy * dy;
        if (r2 > 65536) return it + 1 - Math.log2(0.5 * Math.log(r2) / Math.log(256));
        const xx = (x * x) >> Pn, yy = (y * y) >> Pn, xy = (x * y) >> Pn;
        x = xx - yy + cx;
        y = 2n * xy + cy;
    }
    return -1;
}

async function makeRef(id, x, y, P, maxIter) {
    const n = P / 32 + 1;
    engine.refBegin(toLimbs(x, n), toLimbs(y, n));
    const r = await engine.refRun(maxIter);
    engine.setRef(id, r.orbit);
    return r;
}

// Render a grid around (x, y) at pixel size 2^pxLog2 and compare a sample of
// pixels with ground truth.
async function compare(name, { re, im, pxLog2, maxIter, perturb, grid = 24, refShift = [0, 0], tol = 0.02, bla = false, mayBeUnresolved = false }) {
    const P = 32 * Math.ceil((-pxLog2 + 64) / 32);
    const x = parseDecimal(re, P), y = parseDecimal(im, P);
    const pe = Math.floor(pxLog2), pm = 2 ** (pxLog2 - pe);
    // reference may sit away from the grid center (in pixels)
    const rx = x + doubleToFixed(refShift[0] * pm, pe + P);
    const ry = y + doubleToFixed(refShift[1] * pm, pe + P);
    let refInfo = "";
    if (perturb) {
        const r = await makeRef(1, rx, ry, P, maxIter);
        refInfo = `ref len ${r.orbit.length / 2}${r.escaped ? " (escaped)" : ""}`;
    }
    const half = grid / 2;
    const t = {
        refId: perturb ? 1 : null,
        refX: fixedToDouble(rx, P), refY: fixedToDouble(ry, P),
        w: grid, h: grid,
        // pixel centers, like the renderer (never exactly on special points)
        ox: -half + 0.5 - refShift[0], oy: -half + 0.5 - refShift[1], sx: 1, sy: 1,
        pm, pe, maxIter,
        cMaxLog2: bla ? Math.log2(grid * 1.5 + Math.hypot(...refShift)) + pxLog2 : null,
    };
    const t0 = performance.now();
    const { nu } = engine.renderTile(t);
    const ms = performance.now() - t0;

    let bad = 0, checked = 0, glitches = 0, escaped = 0, worst = 0, proven = 0, unresolved = 0;
    for (let j = 0; j < grid; j += 3) {
        for (let i = 0; i < grid; i += 3) {
            const v = nu[j * grid + i];
            if (v === -2) { glitches++; continue; }
            if (v === -3) { unresolved++; continue; } // ran out of iterations: no claim made
            const cx = rx + doubleToFixed((t.ox + i) * pm, pe + P);
            const cy = ry + doubleToFixed((t.oy + j) * pm, pe + P);
            const truth = truthNu(cx, cy, P, maxIter);
            checked++;
            if (truth >= 0) escaped++;
            if (v === -1) proven++;
            // a proven-interior claim must never escape in exact arithmetic
            const err = truth < 0 || v < 0 ? (truth === v ? 0 : Infinity) : Math.abs(truth - v);
            worst = Math.max(worst, err);
            if (err > tol) bad++;
        }
    }
    check(name, bad === 0 && (checked > 0 || mayBeUnresolved),
        `checked ${checked} (${escaped} escaped, ${proven} proven interior, ${unresolved} unresolved), bad ${bad}, glitch ${glitches}, worst ${worst.toExponential(1)}, ${ms.toFixed(0)}ms ${refInfo}`);
}

// Seahorse valley point. Direct doubles are only trusted while pixels are
// large (the renderer switches to perturbation below 2^-17).
const SEAHORSE = { re: "-0.743643887037158704752191506114774", im: "0.131825904205311970493132056385139" };
await compare("direct, zoom 1e2", { ...SEAHORSE, pxLog2: -16, maxIter: 3000, perturb: false });
await compare("perturbation, zoom 1e2", { ...SEAHORSE, pxLog2: -16, maxIter: 3000, perturb: true });
await compare("perturbation, zoom 1e10", { ...SEAHORSE, pxLog2: -42, maxIter: 3000, perturb: true });

// c = i is a Misiurewicz point (bounded, preperiodic orbit): structure at every depth.
const MIS = { re: "0", im: "1" };
await compare("perturbation, zoom 1e120", { ...MIS, pxLog2: -400, maxIter: 3000, perturb: true });
await compare("perturbation, off-center ref", { ...MIS, pxLog2: -400, maxIter: 3000, perturb: true, refShift: [7, -5] });
await compare("deep path, zoom 1e330", { ...MIS, pxLog2: -1100, maxIter: 4000, perturb: true });
await compare("deep path, zoom 1e1000", { ...MIS, pxLog2: -3330, maxIter: 9000, perturb: true, grid: 12 });

// A reference that escapes early: pixels it cannot serve must be flagged as
// glitches, never silently wrong (all checked pixels must match).
await compare("escaping reference", { ...MIS, pxLog2: -400, maxIter: 3000, perturb: true, refShift: [40, 25] });
await compare("escaping reference, deep", { ...MIS, pxLog2: -1100, maxIter: 4000, perturb: true, refShift: [40, 25] });

// Same cases with bilinear approximation (iteration skipping) enabled.
await compare("BLA, zoom 1e10", { ...SEAHORSE, pxLog2: -42, maxIter: 3000, perturb: true, bla: true });
await compare("BLA, zoom 1e120", { ...MIS, pxLog2: -400, maxIter: 3000, perturb: true, bla: true });
await compare("BLA, off-center ref", { ...MIS, pxLog2: -400, maxIter: 3000, perturb: true, refShift: [7, -5], bla: true });
await compare("BLA, deep path 1e330", { ...MIS, pxLog2: -1100, maxIter: 4000, perturb: true, bla: true });
await compare("BLA, deep path 1e1000", { ...MIS, pxLog2: -3330, maxIter: 9000, perturb: true, grid: 12, bla: true });
await compare("BLA, escaping reference, deep", { ...MIS, pxLog2: -1100, maxIter: 4000, perturb: true, refShift: [40, 25], bla: true });

// Interior detection must never claim a pixel that escapes. The parabolic cusp
// of the period-3 minibrot (c = -7/4) converges/escapes extremely slowly on
// both sides; the period-3 nucleus neighbourhood is solid interior.
await compare("interior claims at parabolic cusp 1e30", { re: "-1.75", im: "0", pxLog2: -100, maxIter: 20000, perturb: true, bla: true, mayBeUnresolved: true });
await compare("interior claims at parabolic cusp 1e30, off-axis", { re: "-1.75", im: "0.0000000000000000000000000000004", pxLog2: -100, maxIter: 20000, perturb: true, bla: true, mayBeUnresolved: true });
await compare("period-3 minibrot interior 1e18", { re: "-1.754877666246692760049508896358528", im: "0", pxLog2: -60, maxIter: 5000, perturb: true, bla: true });

process.exit(failures ? 1 : 0);
