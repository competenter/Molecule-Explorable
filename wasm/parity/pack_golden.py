"""Pack the full reference runs into the compact, committed fixtures used by the tests."""
import gzip, json, sys
from pathlib import Path
here = Path(__file__).parent

def compact(case):
    out = {k: case[k] for k in ("kind", "smiles", "seed", "minimize")}
    if "error" in case:
        out["error"] = case["error"]; return out
    r = case["record"]
    out["record"] = {
        "canonicalSmiles": r["canonicalSmiles"], "inputSmiles": r["inputSmiles"], "identity": r["identity"],
        "atoms": [{k: a[k] for k in ("atom_id", "element", "atomic_number", "aromatic", "explicit_hydrogens", "implicit_hydrogens", "parent_atom_id")} for a in r["atoms"]],
        "bonds": r["bonds"],
        "coordinates": {c["atomId"]: [c["position"]["x"], c["position"]["y"], c["position"]["z"]] for c in r["conformer"]["coordinates"]},
        "embeddingStatus": r["conformer"]["generation"]["embeddingStatus"],
        "minimization": r["conformer"]["minimization"],
    }
    return out

def write(name, obj):
    with gzip.open(here / name, "wt", compresslevel=9) as f:
        json.dump(obj, f, sort_keys=True, separators=(",", ":"))
    print(name, (here / name).stat().st_size, "bytes")

arm, x86 = (json.load(open(p)) for p in sys.argv[1:3])
write("golden.arm64.json.gz", {"rdkitVersion": arm["rdkitVersion"], "platform": "linux/macOS arm64 (CPython 3.13 wheel)", "cases": [compact(c) for c in arm["cases"]]})
write("golden.x86_64.json.gz", {"rdkitVersion": x86["rdkitVersion"], "platform": "linux x86_64 (CPython 3.11 wheel)", "cases": [compact(c) for c in x86["cases"]]})
full = [c for c in arm["cases"] if "record" in c and c["seed"] == 61453]
write("golden_records.json.gz", {"rdkitVersion": arm["rdkitVersion"], "cases": full})
