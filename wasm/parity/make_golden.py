"""Run the existing Python/RDKit engine over the parity corpus and write the reference results as JSON."""
import json, sys, re
from pathlib import Path
from molecule_science.engine import build_custom_molecule, build_molecule, SEED
from molecule_science.errors import ScienceError
from molecule_science.registry import REGISTRY

FIXED_ID = "user-00000000-0000-4000-8000-000000000001"
here = Path(__file__).parent
corpus = json.loads((here / "corpus.json").read_text())

def scrub(value):
    # Remove wall-clock and host-specific fields; everything else is compared.
    if isinstance(value, dict):
        return {k: scrub(v) for k, v in value.items() if k not in {"createdAt", "generatedAt", "os", "pythonVersion", "architecture"}}
    if isinstance(value, list):
        return [scrub(v) for v in value]
    return value

cases = []
def run(kind, smiles, seed, minimize, fn):
    entry = {"kind": kind, "smiles": smiles, "seed": seed, "minimize": minimize}
    try:
        entry["record"] = scrub(fn())
    except ScienceError as e:
        entry["error"] = {"code": e.code, "operation": e.operation, "httpStatus": e.http_status}
    except Exception as e:  # not translated by the engine; recorded so the port can reproduce it
        entry["error"] = {"code": "UNHANDLED_EXCEPTION", "exceptionType": type(e).__name__}
    cases.append(entry)

for spec in REGISTRY:
    for seed in corpus["seeds"][:2]:
        for minimize in (True, False):
            run("curated", spec.stable_id, seed, minimize, lambda s=spec, sd=seed, m=minimize: build_molecule(s.stable_id, sd, m))
for smi in corpus["valid"]:
    for seed in corpus["seeds"]:
        for minimize in (True, False):
            run("custom", smi, seed, minimize, lambda a=smi, sd=seed, m=minimize: build_custom_molecule(a, "Parity", sd, m, FIXED_ID))
for smi in corpus["invalid"]:
    run("custom", smi, SEED, True, lambda a=smi: build_custom_molecule(a, "Parity", SEED, True, FIXED_ID))

import rdkit
out = {"rdkitVersion": rdkit.__version__ if hasattr(rdkit, "__version__") else None, "cases": cases}
target = Path(sys.argv[1]) if len(sys.argv) > 1 else here / "golden.json"
target.write_text(json.dumps(out, sort_keys=True))
print(len(cases), "cases;", sum('error' in c for c in cases), "error cases;", target.stat().st_size, "bytes")
