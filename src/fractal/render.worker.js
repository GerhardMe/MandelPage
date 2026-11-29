// Render worker. The same script serves two roles:
//   - tile workers: hold reference orbits and render tiles
//   - the reference worker: computes reference orbits in arbitrary precision
//
// Messages in:
//   { type: "setRef", id, orbit }            store an orbit (Float64Array)
//   { type: "dropRef", id }
//   { type: "tile", task }                   -> { type: "tile", task, nu, lde }
//   { type: "ref", id, xLimbs, yLimbs, maxIter }  start a new orbit
//   { type: "refExtend", id, maxIter }       continue the current orbit
//   { type: "cancelRef", id }
// Messages out (reference role):
//   { type: "refProgress", id, index }
//   { type: "refDone", id, orbit, escaped }  | { type: "refFail", id, message }

import { createEngine } from "./engine.js";
import wasmUrl from "./wasm/mandel.wasm?url";

const enginePromise = createEngine(wasmUrl);
let currentRef = null; // id of the orbit held in the engine's reference state
const cancelled = new Set();

enginePromise.then(
    () => postMessage({ type: "ready" }),
    (err) => postMessage({ type: "fatal", message: String(err && err.message || err) }),
);

async function runRef(engine, id, maxIter) {
    try {
        const res = await engine.refRun(
            maxIter,
            () => cancelled.has(id),
            (index) => postMessage({ type: "refProgress", id, index }),
        );
        if (!res) return; // cancelled
        postMessage({ type: "refDone", id, orbit: res.orbit, escaped: res.escaped }, [res.orbit.buffer]);
    } catch (err) {
        postMessage({ type: "refFail", id, message: String(err && err.message || err) });
    }
}

self.onmessage = async (e) => {
    const msg = e.data;
    const engine = await enginePromise;
    switch (msg.type) {
        case "tile": {
            try {
                const { nu, lde } = engine.renderTile(msg.task);
                postMessage({ type: "tile", task: msg.task, nu, lde }, [nu.buffer, lde.buffer]);
            } catch (err) {
                postMessage({ type: "tileFail", task: msg.task, message: String(err && err.message || err) });
            }
            break;
        }
        case "setRef":
            engine.setRef(msg.id, msg.orbit);
            break;
        case "dropRef":
            engine.dropRef(msg.id);
            break;
        case "ref":
            // a still-running orbit stops at its next yield
            if (currentRef != null) cancelled.add(currentRef);
            engine.refBegin(msg.xLimbs, msg.yLimbs);
            currentRef = msg.id;
            await runRef(engine, msg.id, msg.maxIter);
            break;
        case "refExtend":
            if (currentRef !== msg.id) {
                postMessage({ type: "refFail", id: msg.id, message: "not current" });
                break;
            }
            cancelled.delete(msg.id);
            await runRef(engine, msg.id, msg.maxIter);
            break;
        case "cancelRef":
            cancelled.add(msg.id);
            break;
    }
};
