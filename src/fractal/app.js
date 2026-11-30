// Page wiring: view state, gestures, panels, URL, keyboard, settings.

import { fixedToDouble } from "./bigfixed.js";
import { attachGestures } from "./gestures.js";
import { JuliaView } from "./julia.js";
import { Renderer, ITER_CAP } from "./renderer.js";
import { View, formatZoom } from "./view.js";

const $ = (s) => document.querySelector(s);
const canvas = $("#view");
const MIN_ZOOM_LOG2 = -2;
const SETTINGS_KEY = "mandel.settings.v3";

// ---------------- state ----------------

let view = viewFromHash() || View.home();
let dpr = 1;
let cssW = 1, cssH = 1;
let juliaPoint = null; // exact point {x, y, P}

const settings = {
    color: "#00ffff", mode: "glow", glow: 80, fill: false,
    autoIter: true, iterations: 1000, quality: "native",
    juliaAuto: true, juliaIter: 500, juliaGlow: 30,
    ...loadSettings(),
};

const renderer = new Renderer(canvas, {
    onDraw: positionMarker,
    onStatus: showStatus,
    onFrameDone: () => scheduleHashUpdate(),
});
const julia = new JuliaView($("#juliaCanvas"));

function loadSettings() {
    try {
        return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {};
    } catch (_) {
        return {};
    }
}

function saveSettings() {
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (_) { /* private mode etc. */ }
}

// ---------------- view changes ----------------

function changed() {
    renderer.setView(view);
}

function zoomAt(factor, x, y) {
    if (view.zoomLog2 + Math.log2(factor) < MIN_ZOOM_LOG2) factor = 2 ** (MIN_ZOOM_LOG2 - view.zoomLog2);
    view.zoomAt(factor, (x - cssW / 2) * dpr, (y - cssH / 2) * dpr, renderer.minDim);
    changed();
}

let anim = 0;
function animateZoom(factor, x, y, ms = 260) {
    cancelAnimationFrame(anim);
    const t0 = performance.now();
    let done = 0; // log2 of factor applied so far
    const total = Math.log2(factor);
    const step = () => {
        const t = Math.min(1, (performance.now() - t0) / ms);
        const eased = 1 - (1 - t) ** 3;
        const target = total * eased;
        zoomAt(2 ** (target - done), x, y);
        done = target;
        if (t < 1) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
}

attachGestures(canvas, {
    pan(dx, dy) {
        cancelAnimationFrame(anim);
        view.pan(dx * dpr, dy * dpr, renderer.minDim);
        changed();
    },
    zoom(f, x, y) {
        cancelAnimationFrame(anim);
        zoomAt(f, x, y);
    },
    doubleTap: (x, y) => animateZoom(4, x, y),
    twoFingerTap: (x, y) => animateZoom(0.25, x, y),
    tap(x, y) {
        if (!$("#julia").hidden) setJuliaFromScreen(x, y);
    },
});

function resize() {
    const r = canvas.getBoundingClientRect();
    cssW = r.width;
    cssH = r.height;
    const native = Math.min(window.devicePixelRatio || 1, 2);
    dpr = settings.quality === "native" ? native : Math.min(native, Number(settings.quality) || 1);
    renderer.resize(cssW, cssH, dpr);
}
new ResizeObserver(resize).observe(canvas);
window.addEventListener("resize", resize);
resize();
changed();

// ---------------- status ----------------

const zoomOut = $("#zoomOut"), iterOut = $("#iterOut"), phaseOut = $("#phaseOut");
const cursorOut = $("#cursorOut");
const engineInfo = $("#engineInfo");

function showStatus(s) {
    zoomOut.textContent = `zoom: ${formatZoom(view.zoomLog2)}x`;
    iterOut.textContent = s.maxIter ? `iter: ${s.maxIter.toLocaleString("en-US")}` : "";
    let phase = "";
    if (s.error) phase = `error: ${s.error}`;
    else if (s.phase === "reference") phase = `reference ${Math.round(s.progress * 100)}%`;
    else if (s.phase === "done") phase = "idle";
    else if (s.phase !== "starting") phase = s.phase;
    phaseOut.textContent = phase;
    if (settings.autoIter && s.maxIter && document.activeElement !== iterInput) iterInput.value = s.maxIter;
    engineInfo.textContent = s.bits
        ? `Perturbation · ${s.bits.toLocaleString("en-US")}-bit reference${s.refs > 1 ? ` · ${s.refs} references` : ""}${s.ms != null ? ` · ${(s.ms / 1000).toFixed(2)} s` : ""}`
        : `Direct double precision${s.ms != null ? ` · ${(s.ms / 1000).toFixed(2)} s` : ""}`;
}

function formatComplex(x, y) {
    return `${x.toFixed(16)} ${y < 0 ? "-" : "+"} ${Math.abs(y).toFixed(16)}i`;
}

canvas.addEventListener("pointermove", (e) => {
    if (e.pointerType !== "mouse") return;
    const r = canvas.getBoundingClientRect();
    const pt = view.pointAt((e.clientX - r.left - cssW / 2) * dpr, (e.clientY - r.top - cssH / 2) * dpr, renderer.minDim);
    cursorOut.textContent = `cursor: ${formatComplex(fixedToDouble(pt.x, pt.P), fixedToDouble(pt.y, pt.P))}`;
});
canvas.addEventListener("pointerleave", () => { cursorOut.textContent = ""; });

// ---------------- panels ----------------

const panels = {
    settings: { el: $("#settings"), btn: $("#btnSettings") },
    julia: { el: $("#julia"), btn: $("#btnJulia") },
    info: { el: $("#info"), btn: $("#btnInfo") },
};
const isPhone = () => window.matchMedia("(max-width: 720px)").matches;

function setPanel(name, open) {
    const p = panels[name];
    if (open) {
        // About covers everything; phones show one window at a time
        for (const other of Object.keys(panels)) {
            if (other !== name && (isPhone() || name === "info" || other === "info")) setPanel(other, false);
        }
    }
    p.el.hidden = !open;
    p.btn.setAttribute("aria-pressed", String(open));
    if (name === "julia") {
        julia.visible = open;
        if (open) {
            syncJuliaSize();
            julia.invalidate();
        }
        positionMarker();
    }
}

for (const [name, p] of Object.entries(panels)) {
    p.btn.addEventListener("click", () => setPanel(name, p.el.hidden));
    p.el.querySelector(".close").addEventListener("click", () => setPanel(name, false));
}

// Windows move by their header and the Julia window resizes from its corner
// (desktop only; on phones they are docked to the bottom).
function dragWithPointer(handle, onMove) {
    handle.addEventListener("pointerdown", (e) => {
        if (isPhone() || e.button !== 0 || e.target.closest("button")) return;
        e.preventDefault();
        handle.setPointerCapture(e.pointerId);
        const start = onMove.begin();
        const x0 = e.clientX, y0 = e.clientY;
        const move = (ev) => onMove(start, ev.clientX - x0, ev.clientY - y0);
        const up = () => {
            handle.removeEventListener("pointermove", move);
            handle.removeEventListener("pointerup", up);
            handle.removeEventListener("pointercancel", up);
        };
        handle.addEventListener("pointermove", move);
        handle.addEventListener("pointerup", up);
        handle.addEventListener("pointercancel", up);
    });
}

for (const p of [panels.settings, panels.julia]) {
    const el = p.el;
    const moveWindow = (r, dx, dy) => {
        const x = Math.max(0, Math.min(window.innerWidth - 60, r.left + dx));
        const y = Math.max(0, Math.min(window.innerHeight - 40, r.top + dy));
        el.style.left = `${x}px`;
        el.style.top = `${y}px`;
        el.style.right = "auto";
    };
    moveWindow.begin = () => el.getBoundingClientRect();
    dragWithPointer(el.querySelector(".appHeader"), moveWindow);
}

const resizeJulia = (r, dx, dy) => {
    panels.julia.el.style.width = `${Math.max(300, r.width + dx)}px`;
    panels.julia.el.style.height = `${Math.max(260, r.height + dy)}px`;
};
resizeJulia.begin = () => panels.julia.el.getBoundingClientRect();
dragWithPointer($("#juliaResizeHandle"), resizeJulia);

$("#btnHome").addEventListener("click", () => {
    view = View.home();
    changed();
});

$("#btnShare").addEventListener("click", async () => {
    updateHash();
    try {
        if (navigator.share && isPhone()) {
            await navigator.share({ title: "Mandelbrot", url: location.href });
            return;
        }
        await navigator.clipboard.writeText(location.href);
        toast("Link copied");
    } catch (_) {
        toast("Copy the address bar to share this spot");
    }
});

let toastTimer = 0;
function toast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 1800);
}

// ---------------- settings ----------------

const colorInput = $("#color"), glowInput = $("#glow"), fillInput = $("#fill");
const autoInput = $("#autoIter"), iterInput = $("#iterations"), qualityInput = $("#quality");

function applyStyle() {
    const style = { color: settings.color, mode: settings.mode, glow: settings.glow, fill: settings.fill };
    document.documentElement.style.setProperty("--accent", settings.color);
    renderer.colorizer.set(style);
    renderer.recolor();
    julia.setStyle({ ...style, glow: settings.juliaGlow });
    saveSettings();
}

colorInput.value = settings.color;
glowInput.value = settings.glow;
fillInput.checked = settings.fill;
document.querySelector(`input[name="style"][value="${settings.mode}"]`).checked = true;
autoInput.checked = settings.autoIter;
iterInput.value = settings.iterations;
qualityInput.value = settings.quality;
renderer.settings.autoIter = settings.autoIter;
renderer.settings.iterations = settings.iterations;

colorInput.addEventListener("input", () => { settings.color = colorInput.value; applyStyle(); });
glowInput.addEventListener("input", () => { settings.glow = Number(glowInput.value); applyStyle(); });
fillInput.addEventListener("change", () => { settings.fill = fillInput.checked; applyStyle(); });
for (const r of document.querySelectorAll('input[name="style"]')) {
    r.addEventListener("change", () => { settings.mode = r.value; applyStyle(); });
}
autoInput.addEventListener("change", () => {
    settings.autoIter = renderer.settings.autoIter = autoInput.checked;
    if (!autoInput.checked) settings.iterations = renderer.settings.iterations = Number(iterInput.value) || 1000;
    saveSettings();
    renderer.rerender();
});
iterInput.addEventListener("change", () => {
    const n = Math.max(1, Math.min(ITER_CAP, Math.round(Number(iterInput.value)) || 1000));
    iterInput.value = n;
    settings.iterations = renderer.settings.iterations = n;
    settings.autoIter = renderer.settings.autoIter = autoInput.checked = false;
    saveSettings();
    renderer.rerender();
});
qualityInput.addEventListener("change", () => {
    settings.quality = qualityInput.value;
    saveSettings();
    resize();
});
applyStyle();

// ---------------- Julia ----------------

const marker = $("#juliaMarker");
const juliaAuto = $("#juliaAuto"), juliaIter = $("#juliaIter"), juliaGlow = $("#juliaGlow");

if (julia.failed) {
    $("#juliaC").textContent = `Julia preview unavailable: ${julia.failed}`;
}

function syncJuliaSize() {
    const r = $("#juliaCanvas").getBoundingClientRect();
    if (r.width && r.height) julia.resize(r.width, r.height, Math.min(window.devicePixelRatio || 1, 2));
}
new ResizeObserver(() => !$("#julia").hidden && syncJuliaSize()).observe($("#julia .juliaWrap"));

function setJuliaPoint(pt) {
    juliaPoint = pt;
    const x = fixedToDouble(pt.x, pt.P), y = fixedToDouble(pt.y, pt.P);
    julia.setC(x, y);
    $("#juliaC").textContent = formatComplex(x, y);
    positionMarker();
}

function setJuliaFromScreen(x, y) {
    setJuliaPoint(view.pointAt((x - cssW / 2) * dpr, (y - cssH / 2) * dpr, renderer.minDim));
}

function positionMarker() {
    if (!juliaPoint || $("#julia").hidden) {
        marker.hidden = true;
        return;
    }
    const o = view.offsetOf(juliaPoint, renderer.minDim);
    const x = cssW / 2 + o.ox / dpr, y = cssH / 2 + o.oy / dpr;
    const inside = x > -30 && y > -30 && x < cssW + 30 && y < cssH + 30;
    marker.hidden = !inside;
    if (inside) marker.style.transform = `translate(${x}px, ${y}px)`;
}

marker.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    marker.setPointerCapture(e.pointerId);
    const r = canvas.getBoundingClientRect();
    const move = (ev) => setJuliaFromScreen(ev.clientX - r.left, ev.clientY - r.top);
    const up = () => {
        marker.removeEventListener("pointermove", move);
        marker.removeEventListener("pointerup", up);
        marker.removeEventListener("pointercancel", up);
    };
    marker.addEventListener("pointermove", move);
    marker.addEventListener("pointerup", up);
    marker.addEventListener("pointercancel", up);
});

juliaGlow.value = settings.juliaGlow;
juliaGlow.addEventListener("input", () => { settings.juliaGlow = Number(juliaGlow.value); applyStyle(); });
juliaAuto.checked = settings.juliaAuto;
juliaIter.value = settings.juliaIter;
julia.autoIter = settings.juliaAuto;
julia.iterations = settings.juliaIter;
julia.hooks.onDraw = () => {
    if (julia.autoIter) juliaIter.value = julia.maxIter;
};
juliaAuto.addEventListener("change", () => {
    settings.juliaAuto = julia.autoIter = juliaAuto.checked;
    saveSettings();
    julia.invalidate();
});
juliaIter.addEventListener("change", () => {
    settings.juliaIter = julia.iterations = Math.max(1, Math.min(50000, Number(juliaIter.value) || 500));
    settings.juliaAuto = julia.autoIter = juliaAuto.checked = false;
    saveSettings();
    julia.invalidate();
});
$("#juliaCenter").addEventListener("click", () => setJuliaFromScreen(cssW / 2, cssH / 2));
$("#juliaReset").addEventListener("click", () => julia.reset());

setJuliaPoint(View.fromDecimal("-0.5125324324513248", "0.5213923730185232", 0).pointAt(0, 0, 1));

// ---------------- URL ----------------

function viewFromHash() {
    const p = new URLSearchParams(location.hash.slice(1));
    if (!p.has("re") || !p.has("im")) return null;
    const z = Number(p.get("z") || "0");
    return View.fromDecimal(p.get("re"), p.get("im"), (Number.isFinite(z) ? z : 0) / Math.log10(2));
}

function updateHash() {
    const { re, im } = view.toDecimal(renderer.minDim);
    const z = (view.zoomLog2 * Math.log10(2)).toFixed(3);
    history.replaceState(null, "", `#re=${re}&im=${im}&z=${z}`);
}

let hashTimer = 0;
function scheduleHashUpdate() {
    clearTimeout(hashTimer);
    hashTimer = setTimeout(updateHash, 300);
}

window.addEventListener("hashchange", () => {
    const v = viewFromHash();
    if (v) {
        view = v;
        changed();
    }
});

// ---------------- keyboard ----------------

window.addEventListener("keydown", (e) => {
    if (e.target.closest("input, select, textarea") || e.metaKey || e.ctrlKey || e.altKey) return;
    const cx = cssW / 2, cy = cssH / 2, pan = Math.min(cssW, cssH) * 0.15;
    const key = e.key;
    if (key === "+" || key === "=") animateZoom(2, cx, cy);
    else if (key === "-" || key === "_") animateZoom(0.5, cx, cy);
    else if (key.startsWith("Arrow")) {
        const d = { ArrowLeft: [pan, 0], ArrowRight: [-pan, 0], ArrowUp: [0, pan], ArrowDown: [0, -pan] }[key];
        view.pan(d[0] * dpr, d[1] * dpr, renderer.minDim);
        changed();
    } else if (key === "0" || key === "Home") $("#btnHome").click();
    else if (key === "j") setPanel("julia", $("#julia").hidden);
    else if (key === "s") setPanel("settings", $("#settings").hidden);
    else if (key === "i" || key === "?") setPanel("info", $("#info").hidden);
    else if (key === "Escape") for (const n of Object.keys(panels)) setPanel(n, false);
    else return;
    e.preventDefault();
});

// Julia panel open by default on large screens
if (!isPhone()) setPanel("julia", true);

// console handle for debugging: mandel.renderer.frame, mandel.view, ...
window.mandel = { renderer, julia, get view() { return view; } };
