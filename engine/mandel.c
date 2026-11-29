// mandel.c — Mandelbrot engine (compiled to standalone WASM, see scripts/build-wasm.sh)
//
// Two parts:
//
// 1. Reference orbit in arbitrary precision.
//    Numbers are fixed point, stored as `n` stacked uint32 limbs (little-endian,
//    two's complement). The top limb is the signed integer part, the rest is
//    fraction, so precision is 32*(n-1) bits and grows with the zoom. Only ONE
//    orbit per frame is computed this way (the expensive part).
//
// 2. Per-pixel perturbation in plain doubles.
//    Every pixel c = C + dc iterates only its difference to the reference:
//        dz' = (2*Z + dz) * dz + dc
//    with rebasing (Zhuoran 2021): whenever |Z + dz| < |dz|, or the reference
//    runs out, restart the reference at Z_0 = 0 with dz = z. Beyond zoom ~1e290
//    the deltas would underflow a double, so they are kept as mantissa * 2^exp
//    until they grow large enough.
//
// Output per sample: smooth iteration count `nu` (or INTERIOR / MAXITER /
// GLITCH) and log2 of the distance estimate in device pixels, for coloring.
// INTERIOR is proven (attracting cycle found); MAXITER means "ran out of
// iterations", which drives the automatic iteration depth.

#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define EXPORT __attribute__((used, visibility("default")))

#define BAILOUT 256.0
#define BAILOUT2 (BAILOUT * BAILOUT)
#define NU_INTERIOR -1.0f
#define NU_GLITCH -2.0f
#define NU_MAXITER -3.0f

// Below this pixel exponent dc no longer fits a normal double comfortably.
#define DEEP_PE -960
// Deep deltas switch to plain doubles once |dz| > 2^DEEP_EXIT.
#define DEEP_EXIT -900

// ======================================================================
// Arbitrary precision fixed point
// ======================================================================

static void fx_add(uint32_t *r, const uint32_t *a, const uint32_t *b, int n)
{
    uint64_t carry = 0;
    for (int i = 0; i < n; i++)
    {
        uint64_t t = (uint64_t)a[i] + b[i] + carry;
        r[i] = (uint32_t)t;
        carry = t >> 32;
    }
}

static void fx_sub(uint32_t *r, const uint32_t *a, const uint32_t *b, int n)
{
    int64_t borrow = 0;
    for (int i = 0; i < n; i++)
    {
        int64_t t = (int64_t)a[i] - b[i] - borrow;
        r[i] = (uint32_t)t;
        borrow = t < 0;
    }
}

static int fx_is_neg(const uint32_t *a, int n)
{
    return (a[n - 1] >> 31) != 0;
}

// r = |a|
static void fx_abs(uint32_t *r, const uint32_t *a, int n)
{
    if (!fx_is_neg(a, n))
    {
        if (r != a)
            memcpy(r, a, (size_t)n * 4);
        return;
    }
    uint64_t carry = 1;
    for (int i = 0; i < n; i++)
    {
        uint64_t t = (uint64_t)(uint32_t)~a[i] + carry;
        r[i] = (uint32_t)t;
        carry = t >> 32;
    }
}

// r = a^2. `prod` is scratch of 2n limbs, `abs` scratch of n limbs.
// Requires |a| < 2^15 so the result's integer part fits the top limb.
static void fx_sqr(uint32_t *r, const uint32_t *a, uint32_t *prod, uint32_t *abs, int n)
{
    fx_abs(abs, a, n);
    memset(prod, 0, (size_t)n * 2 * 4);

    // cross terms a_i * a_j for i < j
    for (int i = 0; i < n; i++)
    {
        uint64_t ai = abs[i];
        if (!ai)
            continue;
        uint64_t carry = 0;
        for (int j = i + 1; j < n; j++)
        {
            uint64_t t = ai * abs[j] + prod[i + j] + carry;
            prod[i + j] = (uint32_t)t;
            carry = t >> 32;
        }
        for (int k = i + n; carry && k < 2 * n; k++)
        {
            uint64_t t = (uint64_t)prod[k] + carry;
            prod[k] = (uint32_t)t;
            carry = t >> 32;
        }
    }

    // double the cross terms
    uint32_t top = 0;
    for (int k = 0; k < 2 * n; k++)
    {
        uint32_t v = prod[k];
        prod[k] = (v << 1) | top;
        top = v >> 31;
    }

    // add the diagonal a_i^2
    uint64_t carry = 0;
    for (int i = 0; i < n; i++)
    {
        uint64_t sq = (uint64_t)abs[i] * abs[i];
        uint64_t lo = (uint64_t)prod[2 * i] + (uint32_t)sq + carry;
        prod[2 * i] = (uint32_t)lo;
        uint64_t hi = (uint64_t)prod[2 * i + 1] + (sq >> 32) + (lo >> 32);
        prod[2 * i + 1] = (uint32_t)hi;
        carry = hi >> 32;
    }

    // drop 32*(n-1) fraction bits
    memcpy(r, prod + (n - 1), (size_t)n * 4);
}

// Exact-enough conversion to double, also for tiny values.
static double fx_to_double(const uint32_t *a, uint32_t *abs, int n)
{
    int neg = fx_is_neg(a, n);
    fx_abs(abs, a, n);
    int k = n - 1;
    while (k >= 0 && abs[k] == 0)
        k--;
    if (k < 0)
        return 0.0;
    double m = (double)abs[k] * 4294967296.0;
    if (k >= 1)
        m += (double)abs[k - 1];
    if (k >= 2)
        m += (double)abs[k - 2] * (1.0 / 4294967296.0);
    double v = ldexp(m, 32 * (k - 1) - 32 * (n - 1));
    return neg ? -v : v;
}

// ---------------- reference orbit state (one at a time) ----------------

static int R_n = 0;       // limbs per number
static uint32_t *R_mem;   // all limb storage
static uint32_t *R_cx, *R_cy, *R_x, *R_y, *R_xx, *R_yy, *R_s, *R_ss, *R_prod, *R_abs;
static int R_index = 0;   // index of the last orbit value written
static int R_escaped = 0;

// Allocate state for `n` limbs and return a pointer where the caller writes
// cx (n limbs) followed by cy (n limbs).
EXPORT uint32_t *ref_begin(int n)
{
    free(R_mem);
    R_n = n;
    R_mem = (uint32_t *)calloc((size_t)n * 11, 4);
    if (!R_mem)
        return 0;
    R_cx = R_mem;
    R_cy = R_cx + n;
    R_x = R_cy + n;
    R_y = R_x + n;
    R_xx = R_y + n;
    R_yy = R_xx + n;
    R_s = R_yy + n;
    R_ss = R_s + n;
    R_abs = R_ss + n;
    R_prod = R_abs + n; // 2n limbs
    R_index = 0;
    R_escaped = 0;
    return R_cx;
}

// Continue the orbit, writing Z_k as (re, im) doubles into out[2k], until
// index `until` is reached or the orbit escapes. Z_0 = 0 is written on the
// first call. Returns the index of the last value written.
EXPORT int ref_step(double *out, int until)
{
    int n = R_n;
    if (R_index == 0)
    {
        out[0] = 0.0;
        out[1] = 0.0;
    }
    while (R_index < until && !R_escaped)
    {
        fx_sqr(R_xx, R_x, R_prod, R_abs, n);
        fx_sqr(R_yy, R_y, R_prod, R_abs, n);
        fx_add(R_s, R_x, R_y, n);
        fx_sqr(R_ss, R_s, R_prod, R_abs, n);

        // y = (x+y)^2 - x^2 - y^2 + cy
        fx_sub(R_ss, R_ss, R_xx, n);
        fx_sub(R_ss, R_ss, R_yy, n);
        fx_add(R_y, R_ss, R_cy, n);
        // x = x^2 - y^2 + cx
        fx_sub(R_x, R_xx, R_yy, n);
        fx_add(R_x, R_x, R_cx, n);

        R_index++;
        double zx = fx_to_double(R_x, R_abs, n);
        double zy = fx_to_double(R_y, R_abs, n);
        out[2 * R_index] = zx;
        out[2 * R_index + 1] = zy;
        if (zx * zx + zy * zy > BAILOUT2)
            R_escaped = 1;
    }
    return R_index;
}

EXPORT int ref_escaped(void)
{
    return R_escaped;
}

// ======================================================================
// Bilinear approximation (BLA)
// ======================================================================
//
// While dz is small compared to Z, one perturbation step is linear:
//     dz' = 2 Z dz + dc   (dz^2 is negligible)
// and l such steps compose into  dz_{m+l} = A dz_m + B dc,  valid while
// |dz_m| < R. Entries are merged pairwise into a table of power-of-two skips
// (8, 16, 32, ... steps) starting at m = 1 + j * 2^k, so a pixel that tracks
// the reference closely can jump thousands of iterations at once.

#define BLA_MIN_LEVEL 3
#define BLA_MAX_LEVELS 40
#define BLA_LIMIT 0x1p500 // don't merge when A or B would get this large

typedef struct
{
    double ax, ay, bx, by, r;
} Bla;

typedef struct
{
    int top; // highest level present
    int count[BLA_MAX_LEVELS];
    Bla *lv[BLA_MAX_LEVELS];
} BlaTable;

// x followed by y
static void bla_merge(Bla *out, const Bla *x, const Bla *y, double cMax)
{
    double ax = y->ax * x->ax - y->ay * x->ay;
    double ay = y->ax * x->ay + y->ay * x->ax;
    double bx = y->ax * x->bx - y->ay * x->by + y->bx;
    double by = y->ax * x->by + y->ay * x->bx + y->by;
    double axm = hypot(x->ax, x->ay);
    double r = 0.0;
    if (x->r > 0.0 && y->r > 0.0 && axm > 0.0 &&
        hypot(ax, ay) < BLA_LIMIT && hypot(bx, by) < BLA_LIMIT)
    {
        r = (y->r - hypot(x->bx, x->by) * cMax) / axm;
        if (r > x->r)
            r = x->r;
        if (r < 0.0)
            r = 0.0;
    }
    out->ax = ax;
    out->ay = ay;
    out->bx = bx;
    out->by = by;
    out->r = r;
}

// cMax: largest |dc| that will be used with this table. eps: accuracy.
EXPORT BlaTable *bla_build(const double *Z, int L, double cMax, double eps)
{
    BlaTable *t = (BlaTable *)calloc(1, sizeof(BlaTable));
    if (!t)
        return 0;
    t->top = BLA_MIN_LEVEL - 1;
    if (L < 2 + (1 << BLA_MIN_LEVEL))
        return t;

    // lowest stored level: merge 2^BLA_MIN_LEVEL single steps directly
    int step = 1 << BLA_MIN_LEVEL;
    int n = (L - 2) / step;
    Bla *lv = (Bla *)malloc((size_t)n * sizeof(Bla));
    if (!lv)
        return t;
    for (int j = 0; j < n; j++)
    {
        int m0 = 1 + j * step;
        Bla acc = {1.0, 0.0, 0.0, 0.0, 1e300};
        for (int m = m0; m < m0 + step; m++)
        {
            double zx = Z[2 * m], zy = Z[2 * m + 1];
            Bla one = {2.0 * zx, 2.0 * zy, 1.0, 0.0, eps * hypot(zx, zy)};
            Bla merged;
            bla_merge(&merged, &acc, &one, cMax);
            acc = merged;
        }
        lv[j] = acc;
    }
    t->lv[BLA_MIN_LEVEL] = lv;
    t->count[BLA_MIN_LEVEL] = n;
    t->top = BLA_MIN_LEVEL;

    // higher levels: pairs of the level below
    for (int k = BLA_MIN_LEVEL + 1; k < BLA_MAX_LEVELS; k++)
    {
        int below = t->count[k - 1];
        int cnt = below / 2;
        if (cnt < 1)
            break;
        Bla *up = (Bla *)malloc((size_t)cnt * sizeof(Bla));
        if (!up)
            break;
        int useful = 0;
        for (int j = 0; j < cnt; j++)
        {
            bla_merge(&up[j], &t->lv[k - 1][2 * j], &t->lv[k - 1][2 * j + 1], cMax);
            useful |= up[j].r > 0.0;
        }
        t->lv[k] = up;
        t->count[k] = cnt;
        t->top = k;
        if (!useful)
            break;
    }
    return t;
}

EXPORT void bla_free(BlaTable *t)
{
    if (!t)
        return;
    for (int k = 0; k < BLA_MAX_LEVELS; k++)
        free(t->lv[k]);
    free(t);
}

// Largest valid skip at reference index n for |dz| = dzMag, or null.
static inline const Bla *bla_lookup(const BlaTable *t, int n, double dzMag, int maxSkip, int *skip)
{
    if (!t || n < 1)
        return 0;
    int rel = n - 1;
    if (rel & ((1 << BLA_MIN_LEVEL) - 1))
        return 0;
    for (int k = t->top; k >= BLA_MIN_LEVEL; k--)
    {
        int len = 1 << k;
        if ((rel & (len - 1)) || len > maxSkip)
            continue;
        int j = rel >> k;
        if (j >= t->count[k])
            continue;
        const Bla *b = &t->lv[k][j];
        if (dzMag < b->r)
        {
            *skip = len;
            return b;
        }
    }
    return 0;
}

// ======================================================================
// Per-pixel iteration
// ======================================================================

static int in_cardioid_or_bulb(double x, double y)
{
    double yy = y * y;
    double dx = x + 1.0;
    if (dx * dx + yy < 0.0625)
        return 1;
    double qx = x - 0.25;
    double q = qx * qx + yy;
    return q * (q + qx) < 0.25 * yy;
}

// Derivative dz/dc, kept as (x, y) * 2^e so it never overflows.
typedef struct
{
    double x, y, inc; // inc = 2^-e, the "+1" in scaled units
    int e;
} Deriv;

static inline void deriv_renorm(Deriv *d)
{
    double m = fmax(fabs(d->x), fabs(d->y));
    if (m > 0x1p200)
    {
        int k = ilogb(m);
        d->x = ldexp(d->x, -k);
        d->y = ldexp(d->y, -k);
        d->e += k;
        d->inc = ldexp(1.0, -d->e);
    }
}

static inline void deriv_step(Deriv *d, double zx, double zy)
{
    // der' = 2 z der + 1
    double nx = 2.0 * (zx * d->x - zy * d->y) + d->inc;
    double ny = 2.0 * (zx * d->y + zy * d->x);
    d->x = nx;
    d->y = ny;
    deriv_renorm(d);
}

// w *= (ax + i ay), keeping w normalized (w.inc unused)
static inline void mul_scaled(Deriv *w, double ax, double ay)
{
    double nx = w->x * ax - w->y * ay;
    double ny = w->x * ay + w->y * ax;
    double m = fmax(fabs(nx), fabs(ny));
    if (m > 0x1p200 || (m < 0x1p-200 && m > 0.0))
    {
        int k = ilogb(m);
        nx = ldexp(nx, -k);
        ny = ldexp(ny, -k);
        w->e += k;
    }
    w->x = nx;
    w->y = ny;
}

// der' = A der + B  (the derivative of a BLA skip)
static inline void deriv_bla(Deriv *d, const Bla *b)
{
    double nx = b->ax * d->x - b->ay * d->y + b->bx * d->inc;
    double ny = b->ax * d->y + b->ay * d->x + b->by * d->inc;
    d->x = nx;
    d->y = ny;
    deriv_renorm(d);
}

static void finish(int it, double zx, double zy, const Deriv *d, double pm, int pe,
                   float *nu, float *lde)
{
    double r2 = zx * zx + zy * zy;
    double lz = 0.5 * log(r2); // ln|z|
    *nu = (float)((double)it + 1.0 - log2(lz / log(BAILOUT)));

    // distance estimate |z| ln|z| / |dz/dc|, in device pixels, as log2
    double dmag = hypot(d->x, d->y);
    if (dmag > 0.0)
        *lde = (float)(log2(sqrt(r2) * lz) - log2(dmag) - (double)d->e - log2(pm) - (double)pe);
    else
        *lde = 64.0f;
}

// No reference: plain double iteration, fine while pixels are > ~2^-42 apart.
static void pixel_direct(double cx, double cy, int maxIter, double pm, int pe,
                         float *nu, float *lde)
{
    if (in_cardioid_or_bulb(cx, cy))
    {
        *nu = NU_INTERIOR; // proven
        *lde = 0.0f;
        return;
    }
    Deriv d = {0.0, 0.0, 1.0, 0};
    double x = 0.0, y = 0.0;
    double px = 0.0, py = 0.0; // periodicity check (Brent)
    int check = 8, since = 0;
    for (int it = 0; it < maxIter; it++)
    {
        double r2 = x * x + y * y;
        if (r2 > BAILOUT2)
        {
            finish(it, x, y, &d, pm, pe, nu, lde);
            return;
        }
        deriv_step(&d, x, y);
        double nx = x * x - y * y + cx;
        y = 2.0 * x * y + cy;
        x = nx;

        if (fabs(x - px) + fabs(y - py) < 1e-15)
        {
            *nu = NU_INTERIOR;
            *lde = 0.0f;
            return;
        }
        if (++since == check)
        {
            since = 0;
            check *= 2;
            px = x;
            py = y;
        }
    }
    *nu = NU_MAXITER;
    *lde = 0.0f;
}

// dc = (ccx, ccy) * 2^pe  (cc is the pixel offset already multiplied by pm)
static void pixel_perturb(const double *Z, int L, const BlaTable *bla, double ccx, double ccy,
                          int maxIter, double pm, int pe, float *nu, float *lde)
{
    Deriv d = {0.0, 0.0, 1.0, 0};
    int it = 0, n = 0, skip = 0;
    double dzx = 0.0, dzy = 0.0;
    double dcx, dcy;

    if (pe < DEEP_PE)
    {
        // dz = (ex, ey) * 2^s. z is indistinguishable from Z here, so escape
        // checks and the derivative use the reference directly.
        double ex = 0.0, ey = 0.0;
        int s = pe;
        double f1 = ldexp(1.0, s), f2 = 1.0; // 2^s, 2^(pe-s)
        for (;;)
        {
            double Zx = Z[2 * n], Zy = Z[2 * n + 1];
            if (Zx * Zx + Zy * Zy > BAILOUT2)
            {
                finish(it, Zx, Zy, &d, pm, pe, nu, lde);
                return;
            }
            if (it >= maxIter)
            {
                *nu = NU_MAXITER;
                *lde = 0.0f;
                return;
            }
            double nx, ny;
            const Bla *b = bla_lookup(bla, n, hypot(ex, ey) * f1, maxIter - it, &skip);
            if (b)
            {
                deriv_bla(&d, b);
                double cx = ccx * f2, cy = ccy * f2;
                nx = b->ax * ex - b->ay * ey + b->bx * cx - b->by * cy;
                ny = b->ax * ey + b->ay * ex + b->bx * cy + b->by * cx;
                n += skip;
                it += skip;
            }
            else
            {
                deriv_step(&d, Zx, Zy);
                nx = 2.0 * (Zx * ex - Zy * ey) + (ex * ex - ey * ey) * f1 + ccx * f2;
                ny = 2.0 * (Zx * ey + Zy * ex) + 2.0 * ex * ey * f1 + ccy * f2;
                n++;
                it++;
            }
            if (n >= L)
            {
                *nu = NU_GLITCH;
                *lde = 0.0f;
                return;
            }

            double m = fmax(fabs(nx), fabs(ny));
            if (m > 0x1p64 || (m < 0x1p-64 && m > 0.0))
            {
                int k = ilogb(m);
                if (s + k < pe - 900)
                    k = pe - 900 - s;
                nx = ldexp(nx, -k);
                ny = ldexp(ny, -k);
                s += k;
                f1 = ldexp(1.0, s);
                f2 = ldexp(1.0, pe - s);
            }
            ex = nx;
            ey = ny;

            if (m > 0.0 && s + ilogb(fmax(fabs(ex), fabs(ey))) > DEEP_EXIT)
            {
                dzx = ldexp(ex, s);
                dzy = ldexp(ey, s);
                break;
            }
        }
    }

    // dc may underflow to (almost) zero for deep zooms; by now |dz| is so much
    // larger that adding it would be a no-op anyway.
    dcx = ldexp(ccx, pe);
    dcy = ldexp(ccy, pe);

    // Interior detection: the orbit returns to a saved point (Brent) AND
    // the multiplier w = dz_n/dz_s over that stretch shrank, i.e. an
    // attracting cycle. "Returns" alone is not enough at deep zoom: exterior
    // pixels shadow a nearby minibrot's repelling cycle for a long time.
    Deriv w = {1.0, 0.0, 0.0, 0}; // dz_it / dz_s, inc unused
    double sx = NAN, sy = NAN;
    int check = it + 16;

    for (;;)
    {
        double Zx = Z[2 * n], Zy = Z[2 * n + 1];
        double zx = Zx + dzx, zy = Zy + dzy;
        double r2 = zx * zx + zy * zy;
        if (r2 > BAILOUT2)
        {
            finish(it, zx, zy, &d, pm, pe, nu, lde);
            return;
        }
        double ex = zx - sx, ey = zy - sy;
        if (ex * ex + ey * ey < 1e-24 && log2(hypot(w.x, w.y)) + w.e < -0.01)
        {
            *nu = NU_INTERIOR;
            *lde = 0.0f;
            return;
        }
        if (it >= check)
        {
            sx = zx;
            sy = zy;
            w.x = 1.0;
            w.y = 0.0;
            w.e = 0;
            check = 2 * check;
        }
        if (it >= maxIter)
        {
            *nu = NU_MAXITER;
            *lde = 0.0f;
            return;
        }
        if (n == L - 1)
        {
            // The reference escaped but this pixel did not; continuing from
            // Z_0 with a large dz would lose dc. Needs another reference.
            *nu = NU_GLITCH;
            *lde = 0.0f;
            return;
        }
        double dz2 = dzx * dzx + dzy * dzy;
        if (n > 0 && r2 < dz2)
        {
            // rebase: restart the reference, keeping z
            dzx = zx;
            dzy = zy;
            n = 0;
            Zx = 0.0;
            Zy = 0.0;
        }
        else
        {
            const Bla *b = bla_lookup(bla, n, sqrt(dz2), maxIter - it, &skip);
            if (b)
            {
                deriv_bla(&d, b);
                mul_scaled(&w, b->ax, b->ay);
                double nx = b->ax * dzx - b->ay * dzy + b->bx * dcx - b->by * dcy;
                dzy = b->ax * dzy + b->ay * dzx + b->bx * dcy + b->by * dcx;
                dzx = nx;
                n += skip;
                it += skip;
                continue;
            }
        }
        deriv_step(&d, zx, zy);
        mul_scaled(&w, 2.0 * zx, 2.0 * zy);
        // dz' = (2Z + dz) dz + dc
        double ax = 2.0 * Zx + dzx, ay = 2.0 * Zy + dzy;
        double nx = ax * dzx - ay * dzy + dcx;
        dzy = ax * dzy + ay * dzx + dcy;
        dzx = nx;
        n++;
        it++;
    }
}

// Render w*h samples. Sample (i, j) lies at pixel offset
//     (ox + i*sx, oy + j*sy)
// from the reference point, in device pixels of size pm * 2^pe.
// If Z is null (L == 0) the reference is (refX, refY) and pixels are iterated
// directly in doubles; otherwise Z holds the reference orbit (L values) and
// `bla` (may be null) its approximation table.
EXPORT void render_tile(const double *Z, int L, const BlaTable *bla, double refX, double refY,
                        int w, int h, double ox, double oy, double sx, double sy,
                        double pm, int pe, int maxIter, float *outNu, float *outLde)
{
    double px = ldexp(pm, pe);
    for (int j = 0; j < h; j++)
    {
        double oyj = oy + (double)j * sy;
        for (int i = 0; i < w; i++)
        {
            double oxi = ox + (double)i * sx;
            int idx = j * w + i;
            if (!Z || L <= 0)
                pixel_direct(refX + oxi * px, refY + oyj * px, maxIter, pm, pe,
                             &outNu[idx], &outLde[idx]);
            else
                pixel_perturb(Z, L, bla, oxi * pm, oyj * pm, maxIter, pm, pe,
                              &outNu[idx], &outLde[idx]);
        }
    }
}

EXPORT void *wasm_malloc(int size)
{
    return malloc((size_t)size);
}

EXPORT void wasm_free(void *p)
{
    free(p);
}
