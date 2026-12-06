#!/usr/bin/env bash
# Builds engine/mandel.c into a standalone WASM module (no Emscripten JS glue).
# Run inside the dev shell:  nix develop --command pnpm build:wasm
set -euo pipefail
cd "$(dirname "$0")/.."
emcc engine/mandel.c -O3 \
  -sSTANDALONE_WASM --no-entry \
  -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB \
  -sEXPORTED_FUNCTIONS='["_ref_begin","_ref_step","_ref_escaped","_render_tile","_bla_build","_bla_free","_wasm_malloc","_wasm_free"]' \
  -o public/mandelbrot/mandel.wasm
echo "built public/mandelbrot/mandel.wasm ($(wc -c < public/mandelbrot/mandel.wasm) bytes)"
