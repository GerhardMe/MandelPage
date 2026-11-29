// Arbitrary precision fixed point on BigInt.
// A value `v` with `P` fraction bits represents v / 2^P.

// m * 2^e without overflowing/underflowing intermediate powers of two.
// `e` may be fractional.
export function ldexp(m, e) {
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

export function bitLength(v) {
    if (v < 0n) v = -v;
    return v === 0n ? 0 : v.toString(2).length;
}

// round(v / 2^k) for k >= 0
export function roundShift(v, k) {
    if (k <= 0) return v << BigInt(-k);
    const K = BigInt(k);
    return (v + (1n << (K - 1n))) >> K;
}

// v / 2^P as a double. P may be fractional and arbitrarily large.
export function fixedToDouble(v, P) {
    if (v === 0n) return 0;
    const neg = v < 0n;
    const a = neg ? -v : v;
    const shift = Math.max(0, bitLength(a) - 60);
    const m = Number(shift ? a >> BigInt(shift) : a);
    const r = ldexp(m, shift - P);
    return neg ? -r : r;
}

// round(d * 2^P) as BigInt. P may be fractional.
export function doubleToFixed(d, P) {
    if (d === 0 || !Number.isFinite(d)) return 0n;
    const Pi = Math.floor(P);
    d = d * 2 ** (P - Pi);
    // d = m * 2^e with integer m (|m| < 2^54)
    const e = Math.floor(Math.log2(Math.abs(d))) - 53;
    const m = BigInt(Math.round(ldexp(d, -e)));
    return roundShift(m, -(e + Pi));
}

// Change the number of fraction bits.
export function rescale(v, from, to) {
    return to >= from ? v << BigInt(to - from) : roundShift(v, from - to);
}

// Two's complement limbs for the WASM engine: `n` uint32 limbs, little
// endian, top limb = integer part. Requires P == 32 * (n - 1).
export function toLimbs(v, n) {
    const out = new Uint32Array(n);
    let u = BigInt.asUintN(32 * n, v);
    for (let i = 0; i < n; i++) {
        out[i] = Number(u & 0xffffffffn);
        u >>= 32n;
    }
    return out;
}

// Parse a decimal string ("-0.75", "1.5e-30") into fixed point.
export function parseDecimal(str, P) {
    const m = String(str).trim().match(/^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i);
    if (!m || (!m[2] && !m[3])) return null;
    const frac = m[3] || "";
    const digits = BigInt((m[2] || "") + frac || "0");
    const exp10 = (parseInt(m[4] || "0", 10) || 0) - frac.length;
    let v;
    if (exp10 >= 0) {
        v = (digits * 10n ** BigInt(exp10)) << BigInt(P);
    } else {
        const den = 10n ** BigInt(-exp10);
        v = ((digits << BigInt(P)) + den / 2n) / den;
    }
    return m[1] === "-" ? -v : v;
}

// Format with `digits` decimals (trailing zeros trimmed).
export function toDecimal(v, P, digits) {
    const neg = v < 0n;
    const a = neg ? -v : v;
    const scaled = roundShift(a * 10n ** BigInt(digits), P);
    let s = scaled.toString().padStart(digits + 1, "0");
    let int = s.slice(0, s.length - digits);
    let frac = s.slice(s.length - digits).replace(/0+$/, "");
    const out = frac ? `${int}.${frac}` : int;
    return neg && out !== "0" ? "-" + out : out;
}
