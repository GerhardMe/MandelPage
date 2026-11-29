// Unified mouse / touch / pen / wheel navigation for an element.
//
//   1 pointer          pan (with momentum on release)
//   2 pointers         pinch-zoom and pan at the same time
//   finger lifted      continues smoothly as a pan, no jump
//   double tap/click   zoom in at that point
//   two-finger tap     zoom out
//   wheel / trackpad   zoom at the cursor (ctrl+wheel = trackpad pinch)
//
// Handlers receive CSS pixel coordinates relative to the element:
//   pan(dx, dy), zoom(factor, x, y), tap(x, y), doubleTap(x, y),
//   twoFingerTap(x, y), active(isActive)

const TAP_MOVE = 10;
const TAP_MS = 300;
const DOUBLE_TAP_MS = 320;
const FRICTION_MS = 325; // momentum decay time constant
const MIN_FLING = 0.25; // px/ms

export function attachGestures(el, h) {
    const pts = new Map();
    let last = null; // { n, x, y, d }
    let moved = 0;
    let maxPts = 0;
    let downAt = 0;
    let samples = []; // recent { t, x, y } of the centroid for fling velocity
    let lastTap = null;
    let fling = 0;
    let activeCount = 0;

    const setActive = (on) => {
        const was = activeCount > 0;
        activeCount += on ? 1 : -1;
        if (activeCount < 0) activeCount = 0;
        const now = activeCount > 0;
        if (now !== was) h.active?.(now);
    };

    function local(e) {
        const r = el.getBoundingClientRect();
        return { x: e.clientX - r.left, y: e.clientY - r.top };
    }

    function summary() {
        const n = pts.size;
        let x = 0, y = 0;
        for (const p of pts.values()) {
            x += p.x;
            y += p.y;
        }
        x /= n;
        y /= n;
        let d = 0;
        if (n >= 2) {
            const [a, b] = [...pts.values()];
            d = Math.hypot(a.x - b.x, a.y - b.y);
        }
        return { n, x, y, d };
    }

    function stopFling() {
        if (fling) {
            cancelAnimationFrame(fling);
            fling = 0;
            setActive(false);
        }
    }

    function startFling() {
        const now = performance.now();
        samples = samples.filter((s) => now - s.t < 100);
        if (samples.length < 2) return;
        const a = samples[0], b = samples[samples.length - 1];
        const dt = b.t - a.t;
        if (dt <= 0) return;
        let vx = (b.x - a.x) / dt, vy = (b.y - a.y) / dt;
        if (Math.hypot(vx, vy) < MIN_FLING) return;
        let t = performance.now();
        setActive(true);
        const step = () => {
            const now = performance.now();
            const dt = Math.min(50, now - t);
            t = now;
            const k = Math.exp(-dt / FRICTION_MS);
            h.pan?.(vx * dt, vy * dt);
            vx *= k;
            vy *= k;
            if (Math.hypot(vx, vy) < 0.02) {
                fling = 0;
                setActive(false);
                return;
            }
            fling = requestAnimationFrame(step);
        };
        fling = requestAnimationFrame(step);
    }

    el.addEventListener("pointerdown", (e) => {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        stopFling();
        try {
            el.setPointerCapture(e.pointerId);
        } catch (_) { /* ignore */ }
        if (pts.size === 0) {
            moved = 0;
            maxPts = 0;
            downAt = performance.now();
            samples = [];
            setActive(true);
        }
        pts.set(e.pointerId, local(e));
        maxPts = Math.max(maxPts, pts.size);
        last = summary();
    });

    el.addEventListener("pointermove", (e) => {
        if (!pts.has(e.pointerId)) return;
        pts.set(e.pointerId, local(e));
        const cur = summary();
        if (last && cur.n === last.n) {
            const dx = cur.x - last.x, dy = cur.y - last.y;
            moved += Math.abs(dx) + Math.abs(dy);
            if (cur.n >= 2 && last.d > 0) moved += Math.abs(cur.d - last.d);
            if (moved > TAP_MOVE || cur.n >= 2) {
                if (dx || dy) h.pan?.(dx, dy);
                if (cur.n >= 2 && last.d > 0 && cur.d > 0) h.zoom?.(cur.d / last.d, cur.x, cur.y);
            }
            samples.push({ t: performance.now(), x: cur.x, y: cur.y });
            if (samples.length > 20) samples.shift();
        }
        last = cur;
    });

    function up(e) {
        if (!pts.has(e.pointerId)) return;
        const p = pts.get(e.pointerId);
        pts.delete(e.pointerId);
        if (pts.size > 0) {
            // re-baseline so the remaining finger doesn't jump
            last = summary();
            samples = [];
            return;
        }
        last = null;
        const quick = performance.now() - downAt < TAP_MS && moved <= TAP_MOVE;
        if (quick && e.type === "pointerup") {
            if (maxPts >= 2) {
                h.twoFingerTap?.(p.x, p.y);
            } else {
                const now = performance.now();
                if (lastTap && now - lastTap.t < DOUBLE_TAP_MS && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 30) {
                    clearTimeout(lastTap.timer);
                    lastTap = null;
                    h.doubleTap?.(p.x, p.y);
                } else {
                    // single tap fires only once a double tap is ruled out
                    lastTap = { t: now, x: p.x, y: p.y, timer: setTimeout(() => h.tap?.(p.x, p.y), DOUBLE_TAP_MS) };
                }
            }
        } else if (maxPts === 1) {
            startFling();
        }
        setActive(false);
    }
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);

    el.addEventListener(
        "wheel",
        (e) => {
            e.preventDefault();
            stopFling();
            const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
            const k = e.ctrlKey ? 0.01 : 0.0015;
            const p = local(e);
            h.zoom?.(Math.exp(-e.deltaY * unit * k), p.x, p.y);
        },
        { passive: false },
    );

    // Safari trackpad pinch
    let gestureScale = 1;
    el.addEventListener("gesturestart", (e) => {
        e.preventDefault();
        gestureScale = 1;
    });
    el.addEventListener("gesturechange", (e) => {
        e.preventDefault();
        const p = local(e);
        h.zoom?.(e.scale / gestureScale, p.x, p.y);
        gestureScale = e.scale;
    });

    return { stopFling };
}
