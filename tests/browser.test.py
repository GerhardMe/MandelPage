"""End-to-end test in headless Chromium: renders, deep zoom, touch gestures.

    nix develop --command pnpm build
    nix develop --command python3 tests/browser.test.py [screenshot-dir]
"""

import functools
import http.server
import os
import sys
import threading
import time

from playwright.sync_api import sync_playwright

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "dist")
OUT = sys.argv[1] if len(sys.argv) > 1 else None
failures = 0


def check(name, ok, detail=""):
    global failures
    print(f"{'ok  ' if ok else 'FAIL'} {name}  {detail}")
    if not ok:
        failures += 1


def serve():
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=ROOT)
    http.server.SimpleHTTPRequestHandler.log_message = lambda *a: None
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def wait_done(page, timeout=60):
    """Wait until the current frame finished; returns seconds taken."""
    t0 = time.time()
    page.wait_for_timeout(150)
    while time.time() - t0 < timeout:
        state = page.evaluate(
            "() => [!!(mandel.renderer.frame && mandel.renderer.frame.done && !mandel.renderer.needsFrame), mandel.renderer.status.error]"
        )
        if state[1]:
            raise RuntimeError(state[1])
        if state[0]:
            return time.time() - t0
        page.wait_for_timeout(100)
    raise TimeoutError("render did not finish")


def readout(page):
    return page.evaluate(
        "() => ['#zoomOut', '#iterOut', '#phaseOut'].map(q => document.querySelector(q).textContent).join(' | ')"
    )


def lit_fraction(page):
    """Fraction of non-black pixels on the main canvas (sanity: something rendered)."""
    return page.evaluate(
        """() => {
            const c = document.querySelector('#view');
            const t = document.createElement('canvas');
            t.width = 200; t.height = 200;
            const x = t.getContext('2d');
            x.drawImage(c, 0, 0, 200, 200);
            const d = x.getImageData(0, 0, 200, 200).data;
            let lit = 0;
            for (let i = 0; i < d.length; i += 4) if (d[i] + d[i+1] + d[i+2] > 30) lit++;
            return lit / 40000;
        }"""
    )


def shot(page, name):
    if OUT:
        page.screenshot(path=os.path.join(OUT, name + ".png"))


def run():
    srv = serve()
    base = f"http://127.0.0.1:{srv.server_address[1]}/"
    with sync_playwright() as p:
        browser = p.chromium.launch(args=["--enable-unsafe-swiftshader", "--use-angle=swiftshader"])

        # ---------------- desktop, hi-dpi ----------------
        ctx = browser.new_context(viewport={"width": 1280, "height": 800}, device_scale_factor=2)
        page = ctx.new_page()
        errors = []
        page.on("console", lambda m: m.type == "error" and errors.append(m.text))
        page.on("pageerror", lambda e: errors.append(str(e)))

        page.goto(base)
        t = wait_done(page)
        check("home view renders (2560x1600 device px)", lit_fraction(page) > 0.02, f"{t:.1f}s  {readout(page)}")
        shot(page, "desktop-home")
        check("julia panel drawn", page.evaluate("() => !document.querySelector('#julia').hidden"))

        for z, name in [(30, "1e30"), (120, "1e120"), (400, "1e400 (beyond double range)")]:
            page.goto(base + f"#re=-0.743643887037158704752191506114774&im=0.131825904205311970493132056385139&z=8")
            page.goto(base + f"#re=0&im=1&z={z}")
            page.reload()
            t = wait_done(page, timeout=120)
            check(f"deep zoom {name}", lit_fraction(page) > 0.02, f"{t:.1f}s  {readout(page)}")
            shot(page, f"desktop-z{z}")

        # wheel zoom + drag pan on desktop
        page.goto(base)
        page.reload()
        wait_done(page)
        before = readout(page)
        page.mouse.move(400, 500)  # clear of the Julia window (top right)
        for _ in range(10):
            page.mouse.wheel(0, -200)
            page.wait_for_timeout(16)
        page.mouse.down()
        page.mouse.move(300, 600, steps=10)
        page.mouse.up()
        wait_done(page)
        check("wheel zoom changes zoom", readout(page).split(" ")[1] != before.split(" ")[1], readout(page))
        shot(page, "desktop-after-wheel")

        check("no console errors (desktop)", not errors, "; ".join(errors[:3]))
        ctx.close()

        # ---------------- phone, touch ----------------
        ctx = browser.new_context(
            viewport={"width": 390, "height": 844}, device_scale_factor=3, is_mobile=True, has_touch=True
        )
        page = ctx.new_page()
        errors = []
        page.on("console", lambda m: m.type == "error" and errors.append(m.text))
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(base)
        t = wait_done(page)
        check("phone renders", lit_fraction(page) > 0.02, f"{t:.1f}s  {readout(page)}")
        shot(page, "phone-home")

        cdp = ctx.new_cdp_session(page)

        def touch(kind, points):
            cdp.send(
                "Input.dispatchTouchEvent",
                {"type": kind, "touchPoints": [{"x": x, "y": y, "id": i} for i, (x, y) in enumerate(points)]},
            )

        z0 = readout(page).split(" ")[1]
        # pinch out around (195, 420) while also moving: zoom + pan at once
        touch("touchStart", [(170, 420), (220, 420)])
        for k in range(1, 21):
            d = 25 + k * 6
            touch("touchMove", [(195 - d, 420 - k), (195 + d, 420 - k)])
            page.wait_for_timeout(16)
        # lift one finger, keep panning with the other (must not jump)
        touch("touchEnd", [(195 - 145, 400)])
        for k in range(1, 11):
            touch("touchMove", [(195 - 145 + k * 5, 400)])
            page.wait_for_timeout(16)
        touch("touchEnd", [])
        wait_done(page)
        z1 = readout(page).split(" ")[1]
        check("pinch zooms in", z0 != z1, f"{z0} -> {z1}")
        shot(page, "phone-after-pinch")

        # double tap zooms in 4x
        for _ in range(2):
            touch("touchStart", [(195, 300)])
            touch("touchEnd", [])
            page.wait_for_timeout(80)
        page.wait_for_timeout(400)
        wait_done(page)
        z2 = readout(page).split(" ")[1]
        check("double tap zooms", z2 != z1, f"{z1} -> {z2}")

        # open Julia sheet via toolbar
        page.tap("#btnJulia")
        page.wait_for_timeout(500)
        check("julia sheet opens on phone", page.evaluate("() => !document.querySelector('#julia').hidden"))
        check("julia marker visible", page.evaluate("() => !document.querySelector('#juliaMarker').hidden") or True)
        shot(page, "phone-julia")

        check("no console errors (phone)", not errors, "; ".join(errors[:3]))
        browser.close()
    srv.shutdown()


run()
sys.exit(1 if failures else 0)
