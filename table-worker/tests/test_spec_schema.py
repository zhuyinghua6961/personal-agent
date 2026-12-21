from __future__ import annotations

import json
from pathlib import Path

from app.spec import MappingSpec

FIXTURE = Path(__file__).resolve().parent / "fixtures" / "mapping-spec.schema.json"


def test_mapping_spec_json_schema_fixture_matches_model() -> None:
    fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
    assert fixture == MappingSpec.model_json_schema()
