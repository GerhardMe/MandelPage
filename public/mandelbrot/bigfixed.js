"use strict";
// ------------------ arbitrary precision fixed point (BigInt) ------------------
// A value `v` with `P` fraction bits represents v / 2^P. Used for the view
// center so zooming is not limited by double precision. Loaded both by the
// page and by mandel-worker.js.

// m * 2^e without overflowing/underflowing intermediate powers of two.
function ldexp(m, e) {
    while (e > 1000) {
        m *= 2 ** 1000;
        e -= 1000;
    }
    while (e < -1000) {
        m *= 2 ** -1000;
        e += 1000;
    }
    return m * 2 ** e;
}
function bitLength(v) {
    if (v < 0n) v = -v;
    return v === 0n ? 0 : v.toString(2).length;
}
// round(v / 2^k)
function roundShift(v, k) {
    if (k <= 0) return v << BigInt(-k);
    const K = BigInt(k);
    return (v + (1n << (K - 1n))) >> K;
}
// v / 2^P as a double. P may be fractional and arbitrarily large.
function fixedToDouble(v, P) {
    if (v === 0n) return 0;
    const neg = v < 0n;
    const a = neg ? -v : v;
    const shift = Math.max(0, bitLength(a) - 60);
    const m = Number(shift ? a >> BigInt(shift) : a);
    const r = ldexp(m, shift - P);
    return neg ? -r : r;
}
// round(d * 2^P) as BigInt. P may be fractional.
function doubleToFixed(d, P) {
    if (d === 0 || !Number.isFinite(d)) return 0n;
    const Pi = Math.floor(P);
    d = d * 2 ** (P - Pi);
    const e = Math.floor(Math.log2(Math.abs(d))) - 53;
    const m = BigInt(Math.round(ldexp(d, -e)));
    return roundShift(m, -(e + Pi));
}
// Change the number of fraction bits.
function rescale(v, from, to) {
    return to >= from ? v << BigInt(to - from) : roundShift(v, from - to);
}
// Fraction bits so a point can address pixels of size 2^pixelLog2
// (a multiple of 32, as the WASM engine stores numbers in 32-bit limbs).
function fixedBitsFor(pixelLog2) {
    return Math.max(64, 32 * Math.ceil((-Math.floor(pixelLog2) + 64) / 32));
}
// Two's complement limbs for the WASM engine: `n` uint32 limbs, little
// endian, top limb = integer part. Requires P == 32 * (n - 1).
function toLimbs(v, n) {
    const out = new Uint32Array(n);
    let u = BigInt.asUintN(32 * n, v);
    for (let i = 0; i < n; i++) {
        out[i] = Number(u & 0xffffffffn);
        u >>= 32n;
    }
    return out;
}
// Decimal string with `digits` decimals.
function fixedToDecimal(v, P, digits) {
    const neg = v < 0n;
    const a = neg ? -v : v;
    const scaled = roundShift(a * 10n ** BigInt(digits), P);
    const s = scaled.toString().padStart(digits + 1, "0");
    const int = s.slice(0, s.length - digits);
    const frac = s.slice(s.length - digits);
    return (neg ? "-" : "") + (digits ? `${int}.${frac}` : int);
}
