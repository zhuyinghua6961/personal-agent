"""Export MappingSpec JSON Schema for the Runtime output contract.

Writes the canonical Pydantic JSON Schema fixture checked by table-worker tests
and the generated TypeScript schema embedded by agent-runtime.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "table-worker"))

from app.spec import MappingSpec

FIXTURE_PATH = ROOT / "table-worker" / "tests" / "fixtures" / "mapping-spec.schema.json"
RUNTIME_SCHEMA_PATH = ROOT / "agent-runtime" / "src" / "table-mapping-schema.ts"


def main() -> None:
    schema = MappingSpec.model_json_schema()
    serialized = json.dumps(schema, ensure_ascii=False, indent=2, sort_keys=True)

    FIXTURE_PATH.parent.mkdir(parents=True, exist_ok=True)
    FIXTURE_PATH.write_text(serialized + "\n", encoding="utf-8")

    RUNTIME_SCHEMA_PATH.write_text(
        "// Generated from table-worker/app/spec.py MappingSpec.model_json_schema().\n"
        "// Regenerate with: python3 table-worker/scripts/export_mapping_schema.py\n"
        "export const tableMappingSpecJSONSchema: Record<string, unknown> = "
        + serialized
        + ";\n",
        encoding="utf-8",
    )


if __name__ == "__main__":
    main()
