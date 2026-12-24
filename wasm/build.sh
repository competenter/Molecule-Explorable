#!/usr/bin/env bash
# Reproducible build of the MOLECULE RDKit WebAssembly module. Requires Docker. Output: wasm/dist/
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p certs && touch certs/.keep
docker build --target deps-stage -t molecule-rdkit-wasm-deps -f Dockerfile.deps .
docker build --target export --output type=local,dest=dist -f Dockerfile.build .
sha256sum dist/molecule_wasm.wasm dist/molecule_wasm.js 2>/dev/null || shasum -a 256 dist/molecule_wasm.wasm dist/molecule_wasm.js
