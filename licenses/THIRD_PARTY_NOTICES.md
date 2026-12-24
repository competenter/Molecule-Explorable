# Third-party notices

MOLECULE's own code is released under the MIT licence (see `LICENSE`). It ships or is built from the following third-party
components. The licence texts that are required to accompany binary distribution are in this folder and are copied to
`/licenses/` in every deployed site (`scripts/build-static.mjs`).

| Component | Where it is used | Licence | Notice / text |
|---|---|---|---|
| **RDKit** 2026.09.1 (`Release_2026_09_1`, commit `fece8caa860bdf6c9c82bdb9253f22a0cf87150c`), Copyright (c) 2006-2015 Rational Discovery LLC, Greg Landrum, Julie Penzotti and others | Compiled to WebAssembly (`web/src/science/rdkit/molecule_wasm.wasm`) and run in the browser | BSD 3-Clause | [`RDKit-BSD-3-Clause.txt`](RDKit-BSD-3-Clause.txt). Redistribution in binary form must reproduce this notice, which is why it ships with the site |
| **Boost** 1.87.0 (headers; `system` library) | Compiled into the RDKit WebAssembly module | Boost Software License 1.0 | [`Boost-1.0.txt`](Boost-1.0.txt). The licence exempts machine-executable object code from reproducing its text; it is included anyway |
| **zlib** 1.3.2 | Statically linked into the RDKit WebAssembly module | zlib licence | [`zlib.txt`](zlib.txt) |
| **Eigen** 3 (header-only, used by RDKit's eigen-solvers) | Compiled into the RDKit WebAssembly module | MPL 2.0 | Source of the Eigen files used: <https://gitlab.com/libeigen/eigen> (unmodified). MPL 2.0 text: <https://www.mozilla.org/MPL/2.0/> |
| **Emscripten** runtime and its C/C++ libraries (musl libc, LLVM libc++) | Part of the WebAssembly module and its JavaScript loader | MIT / University of Illinois-NCSA (Emscripten), MIT (musl), Apache 2.0 with LLVM exception (libc++) | <https://emscripten.org/docs/introducing_emscripten/emscripten_license.html> |
| **3Dmol.js** | 3D viewer (`vendor/3Dmol-min.js`) | BSD 3-Clause (incorporates GLmol, Three.js, jQuery) | `3Dmol-LICENSE.txt`, copied from the npm package at build time |
| **Kekule.js** | 2D drawing editor (`vendor/kekule/`) | MIT | `Kekule-LICENSE.txt`, copied from the npm package at build time |
| **Indigo** (WebAssembly build shipped inside Kekule.js) | Structure arrangement and SMILES conversion in the drawing editor (`vendor/kekule/extra/indigo.*`) | Apache 2.0 | [`Apache-2.0.txt`](Apache-2.0.txt); project: <https://github.com/epam/Indigo> |

## Deliberately not distributed

Kekule.js's npm package also contains Open Babel (GPL-2.0) and InChI WebAssembly builds in `dist/extra/`. MOLECULE's drawing editor does not use
them, and the static build **excludes them** so that no GPL-licensed binary is conveyed with this MIT project. `scripts/check-dist.mjs` fails the
build if they reappear.

## Reproducing the WebAssembly module

`wasm/` contains the Dockerfiles, CMake file and wrapper source used to build the module from the RDKit tag above; `wasm/build.sh` runs them.
RDKit is not modified. This file is engineering documentation of licence obligations as understood by the project, not legal advice.
