"""Export the curated registry (data only) so the browser build needs no Python."""
import json
from pathlib import Path
from molecule_science.registry import REGISTRY
rows = [{
    "id": s.stable_id, "displayName": s.display_name, "inputSmiles": s.input_smiles,
    "atomIdsByMap": {str(k): v for k, v in s.atom_map_ids}, "aliases": list(s.aliases), "tags": list(s.tags),
    "lesson": s.lesson, "sourceKind": s.source_kind.value,
} for s in REGISTRY]
Path(__file__).with_name("registry.json").write_text(json.dumps(rows, indent=1, sort_keys=True))
print(len(rows), "molecules")
