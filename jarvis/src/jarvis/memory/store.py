from __future__ import annotations

from collections.abc import Sequence
import json
import math
import re
import sqlite3
from typing import Any

from jarvis.core.clock import Clock
from jarvis.core.errors import JarvisError, REVISION_CONFLICT
from jarvis.core.text_utils import new_id, normalize_persian_digits, preserve_zwnj
from jarvis.memory.graph import EntityGraph
from jarvis.memory.models import MEMORY_CATEGORIES, MemoryRecord, PROVENANCE_KINDS
from jarvis.storage.database import JarvisDatabase

_DEDUP_TOKEN_RE = re.compile(
    r"[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*|[\u0600-\u06FF\u200c]+"
)


def _parse_json_dict(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    parsed = json.loads(raw)
    return dict(parsed) if isinstance(parsed, dict) else {}


def _dump_json(value: dict[str, Any]) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def _row_to_memory(row: sqlite3.Row) -> MemoryRecord:
    return MemoryRecord(
        id=str(row["id"]),
        category=str(row["category"]),
        title=str(row["title"]),
        content=str(row["content"]),
        provenance=str(row["provenance"]),
        confidence=float(row["confidence"]),
        pinned=bool(row["pinned"]),
        valid=bool(row["valid"]),
        superseded_by=(
            str(row["superseded_by"]) if row["superseded_by"] is not None else None
        ),
        source_ref=str(row["source_ref"]) if row["source_ref"] is not None else None,
        metadata=_parse_json_dict(row["metadata_json"]),
        revision=int(row["revision"]),
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
    )


def _validate_category(category: str) -> None:
    if category not in MEMORY_CATEGORIES:
        raise JarvisError(
            component="memory.store",
            code="INVALID_MEMORY_CATEGORY",
            technical_message=f"Unsupported memory category: {category!r}",
            user_message="The requested memory category is not recognized.",
            likely_causes=[f"Value {category!r} is outside MEMORY_CATEGORIES."],
            suggested_actions=[f"Use one of: {', '.join(sorted(MEMORY_CATEGORIES))}."],
        )


def _validate_provenance(provenance: str) -> None:
    if provenance not in PROVENANCE_KINDS:
        raise JarvisError(
            component="memory.store",
            code="INVALID_PROVENANCE",
            technical_message=f"Unsupported provenance kind: {provenance!r}",
            user_message="The requested memory provenance value is not recognized.",
            likely_causes=[f"Value {provenance!r} is outside PROVENANCE_KINDS."],
            suggested_actions=[f"Use one of: {', '.join(sorted(PROVENANCE_KINDS))}."],
        )


def _validate_confidence(confidence: float) -> float:
    value = float(confidence)
    if not math.isfinite(value) or value < 0.0 or value > 1.0:
        raise JarvisError(
            component="memory.store",
            code="INVALID_CONFIDENCE",
            technical_message=f"Confidence must be a finite float in [0.0, 1.0], got {confidence!r}",
            user_message="Confidence must be a number between 0 and 1.",
            likely_causes=["Out-of-range or non-finite confidence was provided."],
            suggested_actions=["Supply a confidence value between 0.0 and 1.0."],
        )
    return value


def _normalize_dedup_tokens(text: str) -> tuple[frozenset[str], str]:
    normalized = normalize_persian_digits(preserve_zwnj(text)).casefold()
    tokens = frozenset(_DEDUP_TOKEN_RE.findall(normalized))
    compact = " ".join(normalized.split())
    return tokens, compact


def _text_similarity(
    left: tuple[frozenset[str], str],
    right: tuple[frozenset[str], str],
) -> float:
    left_tokens, left_text = left
    right_tokens, right_text = right
    if not left_tokens and not right_tokens:
        return 1.0 if left_text == right_text else 0.0
    union = left_tokens | right_tokens
    if not union:
        return 0.0
    return len(left_tokens & right_tokens) / len(union)


def _memory_not_found(memory_id: str) -> JarvisError:
    return JarvisError(
        component="memory.store",
        code="MEMORY_NOT_FOUND",
        technical_message=f"Memory record not found: {memory_id}",
        user_message="The requested memory record could not be found.",
        likely_causes=["The memory ID may be incorrect or already deleted."],
        suggested_actions=["Refresh the memory list and verify the ID."],
    )


class MemoryStore:
    """Persistent memory store with atomic FTS5 synchronization and entity linking."""

    def __init__(
        self,
        db: JarvisDatabase,
        clock: Clock,
        graph: EntityGraph | None = None,
    ) -> None:
        self.db = db
        self.clock = clock
        self.graph = graph if graph is not None else EntityGraph(db, clock)

    def add_memory(
        self,
        category: str,
        title: str,
        content: str,
        provenance: str = "explicit_fact",
        confidence: float = 0.8,
        source_ref: str | None = None,
        metadata: dict[str, Any] | None = None,
        pinned: bool = False,
        entities: list[tuple[str, str, str | None]] | None = None,
        memory_id: str | None = None,
    ) -> MemoryRecord:
        _validate_category(category)
        _validate_provenance(provenance)
        clean_conf = _validate_confidence(confidence)
        clean_title = preserve_zwnj(title)
        clean_content = preserve_zwnj(content)
        clean_meta = dict(metadata) if metadata else {}
        mid = memory_id or new_id("mem")
        now = self.clock.iso_utc()
        pinned_int = 1 if pinned else 0

        with self.db.transaction() as conn:
            conn.execute(
                """
                INSERT INTO memories (
                    id, category, title, content, provenance, confidence,
                    pinned, valid, superseded_by, source_ref, metadata_json,
                    revision, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    mid,
                    category,
                    clean_title,
                    clean_content,
                    provenance,
                    clean_conf,
                    pinned_int,
                    1,
                    None,
                    source_ref,
                    _dump_json(clean_meta),
                    1,
                    now,
                    now,
                ),
            )
            conn.execute(
                """
                INSERT INTO memories_fts (memory_id, title, content, category)
                VALUES (?, ?, ?, ?)
                """,
                (mid, clean_title, clean_content, category),
            )
            if entities:
                for entity_type, canonical_name, external_key in entities:
                    ent = self.graph.upsert_entity(
                        entity_type=entity_type,
                        canonical_name=canonical_name,
                        external_key=external_key,
                    )
                    self.graph.link_memory_entity(mid, ent.id, role="mentions")

        return MemoryRecord(
            id=mid,
            category=category,
            title=clean_title,
            content=clean_content,
            provenance=provenance,
            confidence=clean_conf,
            pinned=bool(pinned),
            valid=True,
            superseded_by=None,
            source_ref=source_ref,
            metadata=clean_meta,
            revision=1,
            created_at=now,
            updated_at=now,
        )

    def add_commitment(
        self,
        responsible_person: str,
        deliverable: str,
        deadline_utc: str,
        source_ref: str,
        direction: str = "from_other",
        status: str = "open",
        evidence_of_completion: str | None = None,
        confidence: float = 0.85,
        follow_up_policy: dict[str, Any] | str | None = None,
        title: str | None = None,
        entities: list[tuple[str, str, str | None]] | None = None,
    ) -> MemoryRecord:
        clean_person = preserve_zwnj(responsible_person)
        clean_deliverable = preserve_zwnj(deliverable)
        mem_title = title or f"Commitment: {clean_person} - {clean_deliverable}"
        content = (
            f"{clean_person}: {clean_deliverable} "
            f"(deadline: {deadline_utc}, status: {status}, direction: {direction})"
        )
        metadata: dict[str, Any] = {
            "responsible_person": clean_person,
            "deliverable": clean_deliverable,
            "deadline_utc": deadline_utc,
            "direction": direction,
            "status": status,
            "evidence_of_completion": evidence_of_completion,
            "follow_up_policy": follow_up_policy,
        }
        with self.db.transaction():
            record = self.add_memory(
                category="commitment",
                title=mem_title,
                content=content,
                provenance="explicit_fact",
                confidence=confidence,
                source_ref=source_ref,
                metadata=metadata,
                entities=entities,
            )
            person_entity = self.graph.upsert_entity(
                entity_type="person",
                canonical_name=clean_person,
            )
            self.graph.link_memory_entity(record.id, person_entity.id, role="responsible")
        return record

    def add_decision(
        self,
        decision_text: str,
        decision_date: str,
        participants: Sequence[str],
        reasoning: str = "",
        related_projects: Sequence[str] = (),
        supporting_refs: Sequence[str] = (),
        supersedes_id: str | None = None,
        provenance: str = "explicit_fact",
        confidence: float = 0.9,
        title: str | None = None,
        entities: list[tuple[str, str, str | None]] | None = None,
    ) -> MemoryRecord:
        clean_decision = preserve_zwnj(decision_text)
        clean_reasoning = preserve_zwnj(reasoning)
        refs = list(supporting_refs)
        mem_title = title or f"Decision ({decision_date}): {clean_decision[:80]}"
        content = (
            clean_decision
            if not clean_reasoning
            else f"{clean_decision}\nReasoning: {clean_reasoning}"
        )
        metadata: dict[str, Any] = {
            "decision_text": clean_decision,
            "decision_date": decision_date,
            "participants": list(participants),
            "reasoning": clean_reasoning,
            "related_projects": list(related_projects),
            "supporting_refs": refs,
            "supersedes_id": supersedes_id,
        }
        with self.db.transaction() as conn:
            if supersedes_id is not None:
                prior = conn.execute(
                    "SELECT id FROM memories WHERE id = ?",
                    (supersedes_id,),
                ).fetchone()
                if prior is None:
                    raise _memory_not_found(supersedes_id)

            record = self.add_memory(
                category="decision",
                title=mem_title,
                content=content,
                provenance=provenance,
                confidence=confidence,
                source_ref=refs[0] if refs else None,
                metadata=metadata,
                entities=entities,
            )
            if supersedes_id is not None:
                self.invalidate_memory(
                    supersedes_id,
                    reason=f"Superseded by decision {record.id}",
                    superseded_by=record.id,
                )
        return record

    def get_memory(self, memory_id: str) -> MemoryRecord | None:
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM memories WHERE id = ?",
                (memory_id,),
            ).fetchone()
        return _row_to_memory(row) if row is not None else None

    def list_memories(
        self,
        category: str | None = None,
        include_invalid: bool = False,
        pinned_only: bool = False,
        limit: int = 100,
    ) -> list[MemoryRecord]:
        if category is not None:
            _validate_category(category)
        if limit <= 0:
            return []

        clauses: list[str] = []
        params: list[Any] = []
        if category is not None:
            clauses.append("category = ?")
            params.append(category)
        if not include_invalid:
            clauses.append("valid = 1")
        if pinned_only:
            clauses.append("pinned = 1")

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(int(limit))
        sql = f"""
            SELECT * FROM memories
            {where_sql}
            ORDER BY pinned DESC, updated_at DESC, id ASC
            LIMIT ?
        """
        with self.db.transaction() as conn:
            rows = conn.execute(sql, params).fetchall()
        return [_row_to_memory(row) for row in rows]

    def update_memory(
        self,
        memory_id: str,
        title: str | None = None,
        content: str | None = None,
        provenance: str | None = None,
        confidence: float | None = None,
        metadata: dict[str, Any] | None = None,
        expected_revision: int | None = None,
    ) -> MemoryRecord:
        if provenance is not None:
            _validate_provenance(provenance)
        new_conf_override = (
            _validate_confidence(confidence) if confidence is not None else None
        )

        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM memories WHERE id = ?",
                (memory_id,),
            ).fetchone()
            if row is None:
                raise _memory_not_found(memory_id)

            current_rev = int(row["revision"])
            if expected_revision is not None and current_rev != expected_revision:
                raise JarvisError(
                    component="memory.store",
                    code=REVISION_CONFLICT,
                    technical_message=(
                        f"Expected revision {expected_revision} for {memory_id}, "
                        f"found {current_rev}."
                    ),
                    user_message="This memory changed before your update could be applied.",
                    likely_causes=["Another action updated this memory concurrently."],
                    suggested_actions=["Reload the memory record and retry your update."],
                )

            new_title = preserve_zwnj(title) if title is not None else str(row["title"])
            new_content = (
                preserve_zwnj(content) if content is not None else str(row["content"])
            )
            new_prov = provenance if provenance is not None else str(row["provenance"])
            new_conf = (
                new_conf_override
                if new_conf_override is not None
                else float(row["confidence"])
            )
            new_meta = (
                dict(metadata)
                if metadata is not None
                else _parse_json_dict(row["metadata_json"])
            )
            new_rev = current_rev + 1
            now = self.clock.iso_utc()
            category = str(row["category"])

            conn.execute(
                """
                UPDATE memories
                SET title = ?, content = ?, provenance = ?, confidence = ?,
                    metadata_json = ?, revision = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    new_title,
                    new_content,
                    new_prov,
                    new_conf,
                    _dump_json(new_meta),
                    new_rev,
                    now,
                    memory_id,
                ),
            )
            conn.execute("DELETE FROM memories_fts WHERE memory_id = ?", (memory_id,))
            conn.execute(
                """
                INSERT INTO memories_fts (memory_id, title, content, category)
                VALUES (?, ?, ?, ?)
                """,
                (memory_id, new_title, new_content, category),
            )
            return MemoryRecord(
                id=memory_id,
                category=category,
                title=new_title,
                content=new_content,
                provenance=new_prov,
                confidence=new_conf,
                pinned=bool(row["pinned"]),
                valid=bool(row["valid"]),
                superseded_by=(
                    str(row["superseded_by"])
                    if row["superseded_by"] is not None
                    else None
                ),
                source_ref=(
                    str(row["source_ref"]) if row["source_ref"] is not None else None
                ),
                metadata=new_meta,
                revision=new_rev,
                created_at=str(row["created_at"]),
                updated_at=now,
            )

    def pin_memory(self, memory_id: str, pinned: bool = True) -> MemoryRecord:
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM memories WHERE id = ?",
                (memory_id,),
            ).fetchone()
            if row is None:
                raise _memory_not_found(memory_id)

            new_rev = int(row["revision"]) + 1
            now = self.clock.iso_utc()
            conn.execute(
                """
                UPDATE memories
                SET pinned = ?, revision = ?, updated_at = ?
                WHERE id = ?
                """,
                (1 if pinned else 0, new_rev, now, memory_id),
            )
            updated = conn.execute(
                "SELECT * FROM memories WHERE id = ?",
                (memory_id,),
            ).fetchone()
        assert updated is not None
        return _row_to_memory(updated)

    def invalidate_memory(
        self,
        memory_id: str,
        reason: str,
        superseded_by: str | None = None,
    ) -> MemoryRecord:
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM memories WHERE id = ?",
                (memory_id,),
            ).fetchone()
            if row is None:
                raise _memory_not_found(memory_id)

            now = self.clock.iso_utc()
            meta = _parse_json_dict(row["metadata_json"])
            meta["invalidation_reason"] = preserve_zwnj(reason)
            meta["invalidated_at"] = now
            new_rev = int(row["revision"]) + 1
            conn.execute(
                """
                UPDATE memories
                SET valid = 0, superseded_by = ?, metadata_json = ?,
                    revision = ?, updated_at = ?
                WHERE id = ?
                """,
                (superseded_by, _dump_json(meta), new_rev, now, memory_id),
            )
            updated = conn.execute(
                "SELECT * FROM memories WHERE id = ?",
                (memory_id,),
            ).fetchone()
        assert updated is not None
        return _row_to_memory(updated)

    def delete_memory(self, memory_id: str) -> bool:
        with self.db.transaction() as conn:
            conn.execute("DELETE FROM memories_fts WHERE memory_id = ?", (memory_id,))
            conn.execute(
                "DELETE FROM memory_embeddings WHERE memory_id = ?", (memory_id,)
            )
            conn.execute(
                "DELETE FROM memory_entities WHERE memory_id = ?", (memory_id,)
            )
            cursor = conn.execute("DELETE FROM memories WHERE id = ?", (memory_id,))
            return cursor.rowcount > 0

    def save_embedding(
        self,
        memory_id: str,
        model: str,
        vector: list[float],
    ) -> None:
        if not vector or not all(
            isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))
            for v in vector
        ):
            raise JarvisError(
                component="memory.store",
                code="INVALID_EMBEDDING",
                technical_message="Embedding vector must be a non-empty list of finite numbers.",
                user_message="The supplied embedding vector is invalid.",
                likely_causes=["An empty vector or NaN/Inf value was passed."],
                suggested_actions=["Provide a non-empty list of finite float values."],
            )
        clean_vec = [float(v) for v in vector]
        now = self.clock.iso_utc()
        with self.db.transaction() as conn:
            exists = conn.execute(
                "SELECT 1 FROM memories WHERE id = ?",
                (memory_id,),
            ).fetchone()
            if exists is None:
                raise _memory_not_found(memory_id)
            conn.execute(
                """
                INSERT INTO memory_embeddings (memory_id, model, vector_json, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(memory_id) DO UPDATE SET
                    model = excluded.model,
                    vector_json = excluded.vector_json,
                    updated_at = excluded.updated_at
                """,
                (memory_id, model, json.dumps(clean_vec), now),
            )

    def consolidate_duplicates(
        self,
        category: str | None = None,
        similarity_threshold: float = 0.88,
    ) -> list[tuple[str, str]]:
        if category is not None:
            _validate_category(category)
        threshold = float(similarity_threshold)
        if not math.isfinite(threshold) or threshold <= 0.0 or threshold > 1.0:
            raise JarvisError(
                component="memory.store",
                code="INVALID_THRESHOLD",
                technical_message=(
                    f"similarity_threshold must be in (0.0, 1.0], got {similarity_threshold!r}"
                ),
                user_message="The duplicate similarity threshold is out of range.",
                likely_causes=["Threshold was set to <= 0 or > 1."],
                suggested_actions=["Provide a threshold strictly above 0 and at most 1."],
            )

        clauses = ["valid = 1"]
        params: list[Any] = []
        if category is not None:
            clauses.append("category = ?")
            params.append(category)

        sql = f"""
            SELECT * FROM memories
            WHERE {' AND '.join(clauses)}
            ORDER BY pinned DESC, confidence DESC, created_at ASC, id ASC
        """
        consolidated: list[tuple[str, str]] = []
        with self.db.transaction() as conn:
            rows = conn.execute(sql, params).fetchall()
            canonicals_by_cat: dict[str, list[tuple[str, tuple[frozenset[str], str]]]] = {}
            for row in rows:
                mem_id = str(row["id"])
                cat = str(row["category"])
                features = _normalize_dedup_tokens(f"{row['title']} {row['content']}")
                bucket = canonicals_by_cat.setdefault(cat, [])
                matched_canon: tuple[str, float] | None = None
                for canon_id, canon_features in bucket:
                    sim = _text_similarity(features, canon_features)
                    if sim >= threshold:
                        matched_canon = (canon_id, sim)
                        break
                if matched_canon is not None:
                    canon_id, sim = matched_canon
                    self.invalidate_memory(
                        mem_id,
                        reason=f"Consolidated duplicate of {canon_id} (similarity={sim:.3f})",
                        superseded_by=canon_id,
                    )
                    consolidated.append((mem_id, canon_id))
                else:
                    bucket.append((mem_id, features))
        return consolidated
