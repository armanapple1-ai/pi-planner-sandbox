from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any

MEMORY_CATEGORIES: frozenset[str] = frozenset(
    {"episodic", "semantic", "commitment", "decision", "procedural"}
)
PROVENANCE_KINDS: frozenset[str] = frozenset(
    {
        "explicit_fact",
        "ai_interpretation",
        "prediction",
        "assumption",
        "user_confirmed",
    }
)
ENTITY_TYPES: frozenset[str] = frozenset(
    {
        "person",
        "team",
        "email",
        "meeting",
        "jira_issue",
        "story",
        "bug",
        "change",
        "sprint",
        "basket",
        "project",
        "decision",
        "commitment",
        "objective",
    }
)


@dataclass
class MemoryRecord:
    id: str
    category: str
    title: str
    content: str
    provenance: str
    confidence: float
    pinned: bool
    valid: bool
    superseded_by: str | None
    source_ref: str | None
    metadata: dict[str, Any]
    revision: int
    created_at: str
    updated_at: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class EntityRecord:
    id: str
    entity_type: str
    canonical_name: str
    external_key: str | None
    metadata: dict[str, Any]
    created_at: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class EntityLink:
    id: str
    src_entity_id: str
    rel_type: str
    dst_entity_id: str
    source_ref: str | None
    created_at: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class MemorySearchHit:
    memory: MemoryRecord
    score: float
    match_reasons: list[str] = field(default_factory=list)
    matched_entities: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)
