// Thin embind wrapper exposing exactly the RDKit operations that src/molecule_science/engine.py performs.
// No scientific logic lives here: every function forwards to the same RDKit C++ routine the Python binding calls,
// with the same arguments, so the browser module and the Python reference run the same algorithms.
#include <emscripten/bind.h>
#include <emscripten/val.h>

#include <cstdio>
#include <memory>
#include <sstream>
#include <string>
#include <vector>

#include <GraphMol/Atom.h>
#include <GraphMol/Bond.h>
#include <GraphMol/Conformer.h>
#include <GraphMol/Descriptors/Lipinski.h>
#include <GraphMol/Descriptors/MolDescriptors.h>
#include <GraphMol/DistGeomHelpers/Embedder.h>
#include <GraphMol/ForceFieldHelpers/MMFF/AtomTyper.h>
#include <GraphMol/ForceFieldHelpers/MMFF/Builder.h>
#include <GraphMol/ForceFieldHelpers/MMFF/MMFF.h>
#include <GraphMol/GraphMol.h>
#include <GraphMol/MolOps.h>
#include <GraphMol/RDKitBase.h>
#include <GraphMol/SmilesParse/SmilesParse.h>
#include <GraphMol/SmilesParse/SmilesWrite.h>
#include <GraphMol/FileParsers/FileParsers.h>
#include <GraphMol/FileParsers/MolSupplier.h>
#include <GraphMol/FileParsers/MolWriters.h>
#include <GraphMol/PeriodicTable.h>
#include <RDGeneral/FileParseException.h>
#include <algorithm>
#include <cmath>
#include <ForceField/ForceField.h>
#include <RDGeneral/versions.h>

using namespace RDKit;

namespace {

std::string esc(const std::string &s) {
  std::string out;
  out.reserve(s.size() + 2);
  for (char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      default:
        if (static_cast<unsigned char>(c) < 0x20) {
          char b[8];
          std::snprintf(b, sizeof b, "\\u%04x", c);
          out += b;
        } else {
          out += c;
        }
    }
  }
  return out;
}

std::string num(double v) {
  char b[40];
  std::snprintf(b, sizeof b, "%.17g", v);
  return b;
}

class MoleculeMol {
 public:
  explicit MoleculeMol(std::unique_ptr<RWMol> m) : mol_(std::move(m)) {}

  // Chem.MolFromSmiles(smiles, sanitize=<bool>); returns null when RDKit cannot parse.
  static std::unique_ptr<MoleculeMol> fromSmiles(const std::string &smiles, bool sanitize) {
    try {
      SmilesParserParams ps;
      ps.sanitize = sanitize;
      std::unique_ptr<RWMol> m(SmilesToMol(smiles, ps));
      if (!m) return nullptr;
      return std::make_unique<MoleculeMol>(std::move(m));
    } catch (...) {
      return nullptr;
    }
  }

  // Chem.SanitizeMol; returns "" on success, otherwise the RDKit exception type name.
  std::string sanitize() {
    try {
      MolOps::sanitizeMol(*mol_);
      return "";
    } catch (const MolSanitizeException &) {
      return "MolSanitizeException";
    } catch (const std::exception &) {
      return "Exception";
    }
  }

  unsigned int numAtoms() const { return mol_->getNumAtoms(); }
  unsigned int numHeavyAtoms() const { return mol_->getNumHeavyAtoms(); }
  unsigned int fragmentCount() const {
    std::vector<std::vector<int>> frags;
    return MolOps::getMolFrags(*mol_, frags);
  }
  unsigned int conformerCount() const { return mol_->getNumConformers(); }

  void setAtomMapNum(unsigned int idx, int n) { mol_->getAtomWithIdx(idx)->setAtomMapNum(n); }
  void clearAtomMaps() {
    for (auto *a : mol_->atoms()) a->setAtomMapNum(0);
  }

  std::string toSmiles(bool canonical, bool isomeric) const {
    return MolToSmiles(*mol_, isomeric, false, -1, canonical);
  }

  // JSON array, one object per atom in RDKit index order.
  std::string atomsJson() const {
    std::string s = "[";
    bool first = true;
    for (const auto *a : mol_->atoms()) {
      if (!first) s += ",";
      first = false;
      s += "{\"idx\":" + std::to_string(a->getIdx()) + ",\"symbol\":\"" + esc(a->getSymbol()) +
           "\",\"atomicNum\":" + std::to_string(a->getAtomicNum()) +
           ",\"formalCharge\":" + std::to_string(a->getFormalCharge()) +
           ",\"isotope\":" + std::to_string(a->getIsotope()) +
           ",\"radicals\":" + std::to_string(a->getNumRadicalElectrons()) +
           ",\"mapNum\":" + std::to_string(a->getAtomMapNum()) +
           ",\"aromatic\":" + (a->getIsAromatic() ? "true" : "false") +
           ",\"explicitHs\":" + std::to_string(a->getNumExplicitHs()) +
           ",\"implicitHs\":" + std::to_string(a->getNumImplicitHs()) +
           ",\"chiral\":" + (a->getChiralTag() != Atom::CHI_UNSPECIFIED ? "true" : "false") + "}";
    }
    return s + "]";
  }

  // JSON array, one object per bond in RDKit bond order. order = Bond.GetBondTypeAsDouble().
  std::string bondsJson() const {
    std::string s = "[";
    bool first = true;
    for (const auto *b : mol_->bonds()) {
      if (!first) s += ",";
      first = false;
      s += "{\"begin\":" + std::to_string(b->getBeginAtomIdx()) +
           ",\"end\":" + std::to_string(b->getEndAtomIdx()) + ",\"order\":" + num(b->getBondTypeAsDouble()) +
           ",\"aromatic\":" + (b->getIsAromatic() ? "true" : "false") +
           ",\"stereo\":" + (b->getStereo() != Bond::STEREONONE ? "true" : "false") + "}";
    }
    return s + "]";
  }

  // Same calls as engine._calculate_descriptors (Descriptors.MolWt, rdMolDescriptors.CalcNum*).
  std::string descriptorsJson() const {
    int charge = 0;
    for (const auto *a : mol_->atoms()) charge += a->getFormalCharge();
    return "{\"formula\":\"" + esc(Descriptors::calcMolFormula(*mol_)) +
           "\",\"averageMolarMass\":" + num(Descriptors::calcAMW(*mol_)) +
           ",\"formalCharge\":" + std::to_string(charge) +
           ",\"hydrogenBondDonors\":" + std::to_string(Descriptors::calcNumHBD(*mol_)) +
           ",\"hydrogenBondAcceptors\":" + std::to_string(Descriptors::calcNumHBA(*mol_)) +
           ",\"heavyAtomCount\":" + std::to_string(mol_->getNumHeavyAtoms()) +
           ",\"ringCount\":" + std::to_string(Descriptors::calcNumRings(*mol_)) +
           ",\"rotatableBondCount\":" + std::to_string(Descriptors::calcNumRotatableBonds(*mol_)) + "}";
  }

  // Chem.AddHs(mol): a new molecule with explicit hydrogens appended in RDKit's order.
  std::unique_ptr<MoleculeMol> addHs() const {
    std::unique_ptr<RWMol> copy(new RWMol(*mol_));
    MolOps::addHs(*copy);
    return std::make_unique<MoleculeMol>(std::move(copy));
  }

  // AllChem.EmbedMolecule(mol, ETKDGv3 with randomSeed=seed, numThreads=1); returns the conformer id or -1.
  int embed(int seed) {
    DGeomHelpers::EmbedParameters params = DGeomHelpers::ETKDGv3;
    params.randomSeed = seed;
    params.numThreads = 1;
    try {
      return DGeomHelpers::EmbedMolecule(*mol_, params);
    } catch (...) {
      return -1;
    }
  }

  bool enforceChirality() const { return DGeomHelpers::ETKDGv3.enforceChirality; }

  // AllChem.MMFFHasAllMoleculeParams
  // The native helper works on a copy; set-up of MMFF properties re-perceives aromaticity (MMFF model) in place.
  bool mmffHasAllParams() const {
    RWMol copy(*mol_);
    MMFF::MMFFMolProperties props(copy, "MMFF94s");
    return props.isValid();
  }

  // The exact sequence engine.py runs: MMFFGetMoleculeProperties / MMFFGetMoleculeForceField energy,
  // MMFFOptimizeMolecule(maxIters, nonBondedThresh=100.0), then a force field rebuilt on the optimised conformer.
  std::string mmffMinimize(int confId, int maxIters) {
    MMFF::MMFFMolProperties props(*mol_, "MMFF94s");
    if (!props.isValid()) return "{\"setup\":false}";
    std::unique_ptr<ForceFields::ForceField> ff(MMFF::constructForceField(*mol_, &props, 100.0, confId, true));
    if (!ff) return "{\"setup\":false}";
    ff->initialize();
    const double before = ff->calcEnergy();
    // Identical to the body of the Python binding rdForceFields.cpp MMFFOptimizeMolecule: a fresh property set and
    // force field, initialize(), then minimize(maxIters). (The C++ convenience wrapper takes a different path.)
    int code = -1;
    {
      MMFF::MMFFMolProperties optProps(*mol_, "MMFF94s");
      if (optProps.isValid()) {
        std::unique_ptr<ForceFields::ForceField> optFf(MMFF::constructForceField(*mol_, &optProps, 100.0, confId, true));
        optFf->initialize();
        code = optFf->minimize(maxIters);
      }
    }
    std::string out = "{\"setup\":true,\"energyBefore\":" + num(before) + ",\"code\":" + std::to_string(code);
    if (code == 0) {
      // engine.py rebuilds the force field from the *original* property object against the optimised conformer.
      std::unique_ptr<ForceFields::ForceField> ff2(MMFF::constructForceField(*mol_, &props, 100.0, confId, true));
      if (ff2) {
        ff2->initialize();
        out += ",\"energyAfter\":" + num(ff2->calcEnergy());
      }
    }
    return out + "}";
  }


  // ---- graph construction, mirroring engine._canonical_graph_smiles and persistence._build_rdkit_mol -------------
  // atoms: flat [atomicNum, formalCharge, isotope(0=none), aromatic(0/1), mapNum]*N ; bonds: flat [a, b, order*2, aromatic]*M
  static std::unique_ptr<MoleculeMol> fromGraph(const emscripten::val &atomsJs, const emscripten::val &bondsJs) {
    const std::vector<int> atoms = emscripten::convertJSArrayToNumberVector<int>(atomsJs);
    const std::vector<int> bonds = emscripten::convertJSArrayToNumberVector<int>(bondsJs);
    auto rw = std::make_unique<RWMol>();
    for (size_t i = 0; i + 5 <= atoms.size(); i += 5) {
      Atom a(atoms[i]);
      a.setFormalCharge(atoms[i + 1]);
      if (atoms[i + 2] != 0) a.setIsotope(atoms[i + 2]);
      a.setIsAromatic(atoms[i + 3] != 0);
      a.setNoImplicit(true);
      if (atoms[i + 4] != 0) a.setAtomMapNum(atoms[i + 4]);
      rw->addAtom(&a, true, false);
    }
    for (size_t i = 0; i + 4 <= bonds.size(); i += 4) {
      Bond::BondType t = Bond::SINGLE;
      switch (bonds[i + 2]) {
        case 2: t = Bond::SINGLE; break;
        case 3: t = Bond::AROMATIC; break;
        case 4: t = Bond::DOUBLE; break;
        case 6: t = Bond::TRIPLE; break;
        default: return nullptr;
      }
      rw->addBond(bonds[i], bonds[i + 1], t);
      if (bonds[i + 3]) rw->getBondBetweenAtoms(bonds[i], bonds[i + 1])->setIsAromatic(true);
    }
    return std::make_unique<MoleculeMol>(std::move(rw));
  }

  // Chem.Conformer + AddConformer(assignId=True); flat [x0,y0,z0,...].
  void addConformer(const emscripten::val &xyzJs) {
    const std::vector<double> xyz = emscripten::convertJSArrayToNumberVector<double>(xyzJs);
    if (xyz.size() != 3 * static_cast<size_t>(mol_->getNumAtoms())) return;
    auto *conf = new Conformer(mol_->getNumAtoms());
    for (unsigned int i = 0; i < mol_->getNumAtoms(); ++i) conf->setAtomPos(i, RDGeom::Point3D(xyz[3 * i], xyz[3 * i + 1], xyz[3 * i + 2]));
    mol_->addConformer(conf, true);
  }
  void setProp(const std::string &k, const std::string &v) { mol_->setProp(k, v); }
  bool hasProp(const std::string &k) const { return mol_->hasProp(k); }
  std::string getProp(const std::string &k) const { std::string v; mol_->getPropIfPresent(k, v); return v; }

  // SDWriter with SetForceV3000(True), one record.
  std::string toSdfV3000() const {
    std::ostringstream os;
    {
      SDWriter writer(&os);
      writer.setForceV3000(true);
      writer.write(*mol_);
      writer.close();
    }
    return os.str();
  }

  // ForwardSDMolSupplier(sanitize=True, removeHs=False, strictParsing=True), exactly one record or null.
  static std::unique_ptr<MoleculeMol> fromSdf(const std::string &text) {
    try {
      auto *is = new std::istringstream(text);
      ForwardSDMolSupplier supplier(is, true, true, false, true);
      std::unique_ptr<RWMol> first;
      int count = 0;
      while (!supplier.atEnd()) {
        std::unique_ptr<ROMol> m(supplier.next());
        ++count;
        if (!m) return nullptr;
        if (count == 1) first.reset(new RWMol(*m));
      }
      if (count != 1) return nullptr;
      return std::make_unique<MoleculeMol>(std::move(first));
    } catch (...) {
      return nullptr;
    }
  }

  // Flat [x0,y0,z0,x1,...] for a conformer, as a JSON array with full double precision.
  std::string coordinatesJson(int confId) const {
    const Conformer &conf = mol_->getConformer(confId);
    std::string s = "[";
    for (unsigned int i = 0; i < mol_->getNumAtoms(); ++i) {
      const auto &p = conf.getAtomPos(i);
      if (i) s += ",";
      s += num(p.x) + "," + num(p.y) + "," + num(p.z);
    }
    return s + "]";
  }

 private:
  std::unique_ptr<RWMol> mol_;
};

std::string rdkitVersionString() { return RDKit::rdkitVersion; }

}  // namespace

EMSCRIPTEN_BINDINGS(molecule_wasm) {
  emscripten::function("rdkitVersion", &rdkitVersionString);
  emscripten::class_<MoleculeMol>("Molecule")
      .class_function("fromSmiles", &MoleculeMol::fromSmiles)
      .function("sanitize", &MoleculeMol::sanitize)
      .function("numAtoms", &MoleculeMol::numAtoms)
      .function("numHeavyAtoms", &MoleculeMol::numHeavyAtoms)
      .function("fragmentCount", &MoleculeMol::fragmentCount)
      .function("conformerCount", &MoleculeMol::conformerCount)
      .function("setAtomMapNum", &MoleculeMol::setAtomMapNum)
      .function("clearAtomMaps", &MoleculeMol::clearAtomMaps)
      .function("toSmiles", &MoleculeMol::toSmiles)
      .function("atomsJson", &MoleculeMol::atomsJson)
      .function("bondsJson", &MoleculeMol::bondsJson)
      .function("descriptorsJson", &MoleculeMol::descriptorsJson)
      .function("addHs", &MoleculeMol::addHs)
      .function("embed", &MoleculeMol::embed)
      .function("enforceChirality", &MoleculeMol::enforceChirality)
      .function("mmffHasAllParams", &MoleculeMol::mmffHasAllParams)
      .function("mmffMinimize", &MoleculeMol::mmffMinimize)
      .function("coordinatesJson", &MoleculeMol::coordinatesJson)
      .class_function("fromGraph", &MoleculeMol::fromGraph)
      .function("addConformer", &MoleculeMol::addConformer)
      .function("setProp", &MoleculeMol::setProp)
      .function("hasProp", &MoleculeMol::hasProp)
      .function("getProp", &MoleculeMol::getProp)
      .function("toSdfV3000", &MoleculeMol::toSdfV3000)
      .class_function("fromSdf", &MoleculeMol::fromSdf);
}
