"""Reference comparison evidence from the Python engine for a set of molecule pairs."""
import json, sys
from pathlib import Path
from molecule_science.engine import build_molecule, build_custom_molecule, compare_molecule_records, SEED
ID1 = "user-00000000-0000-4000-8000-000000000001"; ID2 = "user-00000000-0000-4000-8000-000000000002"
pairs = [("ethanol","dimethyl-ether"),("propanal","propanone"),("butane","isobutane"),("benzene","cyclohexane"),("acetic-acid","methylamine"),("ethanol","ethanol")]
out = []
for a, b in pairs:
    r = compare_molecule_records(build_molecule(a, SEED, True), build_molecule(b, SEED, True))
    out.append({"left": a, "right": b, "kind": "curated", "evidence": r["evidence"], "status": r["status"]})
customs = [("CCO","COC"),("CC(C)=O","CCC=O"),("c1ccccc1","C1CCCCC1"),("OCC","CCO"),("CC(=O)Nc1ccc(O)cc1","CC(=O)Nc1ccc(O)cc1"),("C1CC1","C=CC")]
for a, b in customs:
    l = build_custom_molecule(a, "A", SEED, True, ID1); r = build_custom_molecule(b, "B", SEED, True, ID2)
    res = compare_molecule_records(l, r)
    out.append({"left": a, "right": b, "kind": "custom", "evidence": res["evidence"], "status": res["status"]})
Path(__file__).with_name("golden_compare.json").write_text(json.dumps(out, sort_keys=True, indent=1))
print(len(out), "comparisons")
