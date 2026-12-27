from __future__ import annotations

import json
import sqlite3
from typing import Any

from jarvis.core.clock import Clock
from jarvis.core.errors import JarvisError
from jarvis.core.text_utils import new_id, normalize_persian_digits, preserve_zwnj
from jarvis.memory.models import ENTITY_TYPES, EntityLink, EntityRecord
from jarvis.storage.database import JarvisDatabase


def _parse_json_dict(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    parsed = json.loads(raw)
    return dict(parsed) if isinstance(parsed, dict) else {}


def _dump_json(value: dict[str, Any]) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def _row_to_entity(row: sqlite3.Row, prefix: str = "") -> EntityRecord:
    return EntityRecord(
        id=str(row[f"{prefix}id"]),
        entity_type=str(row[f"{prefix}entity_type"]),
        canonical_name=str(row[f"{prefix}canonical_name"]),
        external_key=(
            str(row[f"{prefix}external_key"])
            if row[f"{prefix}external_key"] is not None
            else None
        ),
        metadata=_parse_json_dict(row[f"{prefix}metadata_json"]),
        created_at=str(row[f"{prefix}created_at"]),
    )


def _row_to_link(row: sqlite3.Row) -> EntityLink:
    return EntityLink(
        id=str(row["id"]),
        src_entity_id=str(row["src_entity_id"]),
        rel_type=str(row["rel_type"]),
        dst_entity_id=str(row["dst_entity_id"]),
        source_ref=str(row["source_ref"]) if row["source_ref"] is not None else None,
        created_at=str(row["created_at"]),
    )


def _validate_entity_type(entity_type: str) -> str:
    if entity_type not in ENTITY_TYPES:
        raise JarvisError(
            component="memory.graph",
            code="INVALID_ENTITY_TYPE",
            technical_message=f"Unsupported entity_type: {entity_type!r}",
            user_message="The requested entity type is not recognized.",
            likely_causes=[f"Value {entity_type!r} is outside ENTITY_TYPES."],
            suggested_actions=[f"Use one of: {', '.join(sorted(ENTITY_TYPES))}."],
        )
    return entity_type


def _require_non_empty(value: str, field_name: str) -> str:
    cleaned = preserve_zwnj(value)
    if not cleaned:
        raise JarvisError(
            component="memory.graph",
            code="INVALID_ENTITY_INPUT",
            technical_message=f"{field_name} must be non-empty.",
            user_message=f"A non-empty value is required for {field_name}.",
            likely_causes=[f"Empty or whitespace-only {field_name} was provided."],
            suggested_actions=[f"Provide a valid {field_name}."],
        )
    return cleaned


class EntityGraph:
    """Thread-safe entity graph backed by entities, entity_links, and memory_entities."""

    def __init__(self, db: JarvisDatabase, clock: Clock) -> None:
        self.db = db
        self.clock = clock

    def upsert_entity(
        self,
        entity_type: str,
        canonical_name: str,
        external_key: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> EntityRecord:
        _validate_entity_type(entity_type)
        clean_name = _require_non_empty(canonical_name, "canonical_name")
        clean_key = (
            external_key.strip() if external_key and external_key.strip() else None
        )
        incoming_meta = dict(metadata) if metadata else {}

        with self.db.transaction() as conn:
            existing: sqlite3.Row | None = None
            if clean_key is not None:
                existing = conn.execute(
                    """
                    SELECT * FROM entities
                    WHERE entity_type = ? AND external_key = ?
                    LIMIT 1
                    """,
                    (entity_type, clean_key),
                ).fetchone()
            elif clean_name.isascii():
                existing = conn.execute(
                    """
                    SELECT * FROM entities
                    WHERE entity_type = ? AND LOWER(canonical_name) = LOWER(?)
                    ORDER BY created_at ASC, id ASC
                    LIMIT 1
                    """,
                    (entity_type, clean_name),
                ).fetchone()
            else:
                target_cf = clean_name.casefold()
                candidates = conn.execute(
                    """
                    SELECT * FROM entities
                    WHERE entity_type = ?
                    ORDER BY created_at ASC, id ASC
                    """,
                    (entity_type,),
                ).fetchall()
                for row in candidates:
                    if str(row["canonical_name"]).casefold() == target_cf:
                        existing = row
                        break

            if existing is not None:
                merged_meta = _parse_json_dict(existing["metadata_json"])
                if incoming_meta:
                    updated_meta = {**merged_meta, **incoming_meta}
                    if updated_meta != merged_meta:
                        conn.execute(
                            "UPDATE entities SET metadata_json = ? WHERE id = ?",
                            (_dump_json(updated_meta), str(existing["id"])),
                        )
                        merged_meta = updated_meta
                return EntityRecord(
                    id=str(existing["id"]),
                    entity_type=str(existing["entity_type"]),
                    canonical_name=str(existing["canonical_name"]),
                    external_key=(
                        str(existing["external_key"])
                        if existing["external_key"] is not None
                        else None
                    ),
                    metadata=merged_meta,
                    created_at=str(existing["created_at"]),
                )

            entity_id = new_id("ent")
            created_at = self.clock.iso_utc()
            conn.execute(
                """
                INSERT INTO entities (
                    id, entity_type, canonical_name, external_key, metadata_json, created_at
                ) VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    entity_id,
                    entity_type,
                    clean_name,
                    clean_key,
                    _dump_json(incoming_meta),
                    created_at,
                ),
            )
            return EntityRecord(
                id=entity_id,
                entity_type=entity_type,
                canonical_name=clean_name,
                external_key=clean_key,
                metadata=incoming_meta,
                created_at=created_at,
            )

    def link_entities(
        self,
        src_entity_id: str,
        rel_type: str,
        dst_entity_id: str,
        source_ref: str | None = None,
    ) -> EntityLink:
        clean_src = _require_non_empty(src_entity_id, "src_entity_id")
        clean_rel = _require_non_empty(rel_type, "rel_type")
        clean_dst = _require_non_empty(dst_entity_id, "dst_entity_id")

        with self.db.transaction() as conn:
            existing = conn.execute(
                """
                SELECT * FROM entity_links
                WHERE src_entity_id = ? AND rel_type = ? AND dst_entity_id = ?
                LIMIT 1
                """,
                (clean_src, clean_rel, clean_dst),
            ).fetchone()
            if existing is not None:
                return _row_to_link(existing)

            link_id = new_id("elnk")
            created_at = self.clock.iso_utc()
            conn.execute(
                """
                INSERT INTO entity_links (
                    id, src_entity_id, rel_type, dst_entity_id, source_ref, created_at
                ) VALUES (?, ?, ?, ?, ?, ?)
                """,
                (link_id, clean_src, clean_rel, clean_dst, source_ref, created_at),
            )
            return EntityLink(
                id=link_id,
                src_entity_id=clean_src,
                rel_type=clean_rel,
                dst_entity_id=clean_dst,
                source_ref=source_ref,
                created_at=created_at,
            )

    def link_memory_entity(
        self,
        memory_id: str,
        entity_id: str,
        role: str = "mentions",
    ) -> None:
        clean_memory_id = _require_non_empty(memory_id, "memory_id")
        clean_entity_id = _require_non_empty(entity_id, "entity_id")
        clean_role = _require_non_empty(role, "role")
        with self.db.transaction() as conn:
            conn.execute(
                """
                INSERT OR IGNORE INTO memory_entities (memory_id, entity_id, role)
                VALUES (?, ?, ?)
                """,
                (clean_memory_id, clean_entity_id, clean_role),
            )

    def neighbors(
        self,
        entity_id: str,
        rel_type: str | None = None,
    ) -> list[tuple[EntityLink, EntityRecord]]:
        params: list[Any] = [entity_id, entity_id, entity_id]
        rel_clause = ""
        if rel_type is not None:
            rel_clause = "AND l.rel_type = ?"
            params.append(rel_type)

        sql = f"""
            SELECT l.id, l.src_entity_id, l.rel_type, l.dst_entity_id, l.source_ref, l.created_at,
                   e.id AS e_id, e.entity_type AS e_entity_type,
                   e.canonical_name AS e_canonical_name, e.external_key AS e_external_key,
                   e.metadata_json AS e_metadata_json, e.created_at AS e_created_at
            FROM entity_links l
            JOIN entities e
              ON e.id = CASE WHEN l.src_entity_id = ? THEN l.dst_entity_id ELSE l.src_entity_id END
            WHERE (l.src_entity_id = ? OR l.dst_entity_id = ?)
            {rel_clause}
            ORDER BY l.created_at ASC, l.id ASC
        """
        with self.db.transaction() as conn:
            rows = conn.execute(sql, params).fetchall()
        return [(_row_to_link(row), _row_to_entity(row, prefix="e_")) for row in rows]

    def find_by_key(self, external_key: str) -> list[EntityRecord]:
        clean_key = (external_key or "").strip()
        if not clean_key:
            return []
        with self.db.transaction() as conn:
            rows = conn.execute(
                """
                SELECT * FROM entities
                WHERE external_key = ?
                ORDER BY created_at ASC, id ASC
                """,
                (clean_key,),
            ).fetchall()
        return [_row_to_entity(row) for row in rows]

    def find_by_name(
        self,
        name_query: str,
        entity_type: str | None = None,
    ) -> list[EntityRecord]:
        clean_query = preserve_zwnj(name_query or "")
        if not clean_query:
            return []
        if entity_type is not None:
            _validate_entity_type(entity_type)

        needle = normalize_persian_digits(clean_query).casefold()
        with self.db.transaction() as conn:
            if entity_type is not None:
                rows = conn.execute(
                    """
                    SELECT * FROM entities
                    WHERE entity_type = ?
                    ORDER BY created_at ASC, id ASC
                    """,
                    (entity_type,),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT * FROM entities
                    ORDER BY created_at ASC, id ASC
                    """
                ).fetchall()
        matches: list[EntityRecord] = []
        for row in rows:
            candidate = normalize_persian_digits(str(row["canonical_name"])).casefold()
            if needle in candidate:
                matches.append(_row_to_entity(row))
        return matches

    def memories_for_entity(self, entity_id: str) -> list[str]:
        if not entity_id:
            return []
        with self.db.transaction() as conn:
            entity_ids: set[str] = {entity_id}
            link_rows = conn.execute(
                """
                SELECT src_entity_id, dst_entity_id
                FROM entity_links
                WHERE src_entity_id = ? OR dst_entity_id = ?
                """,
                (entity_id, entity_id),
            ).fetchall()
            for row in link_rows:
                entity_ids.add(str(row["src_entity_id"]))
                entity_ids.add(str(row["dst_entity_id"]))

            placeholders = ", ".join("?" for _ in entity_ids)
            mem_rows = conn.execute(
                f"""
                SELECT DISTINCT memory_id
                FROM memory_entities
                WHERE entity_id IN ({placeholders})
                ORDER BY memory_id ASC
                """,
                sorted(entity_ids),
            ).fetchall()
        return [str(row["memory_id"]) for row in mem_rows]
