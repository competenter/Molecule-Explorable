# Built inside the RDKit source tree as Code/MoleculeWasm (see build.sh). Links only the RDKit components that
# MOLECULE's engine uses: SMILES parsing, sanitisation, descriptors, ETKDGv3 embedding and MMFF94s.
add_executable(molecule_wasm src/molecule_wasm.cpp)
target_link_libraries(molecule_wasm
  Descriptors SubstructMatch SmilesParse FileParsers GraphMol RDGeometryLib RDGeneral
  DistGeomHelpers DistGeometry ForceFieldHelpers ForceField EigenSolvers Alignment)
set_target_properties(molecule_wasm PROPERTIES LINK_FLAGS "--bind")
