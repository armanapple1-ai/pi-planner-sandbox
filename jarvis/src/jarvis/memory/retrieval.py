from __future__ import annotations

from collections.abc import Iterable, Iterator, Sequence
from datetime import datetime, timezone
import json
import math
import re
import sqlite3
from typing import Any, Protocol, TypeVar

from jarvis.core.clock import Clock
from jarvis.core.text_utils import extract_jira_keys, normalize_persian_digits, preserve_zwnj
from jarvis.memory.graph import EntityGraph
from jarvis.memory.models import MemoryRecord, MemorySearchHit
from jarvis.storage.database import JarvisDatabase

_QUERY_TOKEN_RE = re.compile(
    r"[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*|[\u0600-\u06FF\u200c]+"
)
_PINNED_BOOST = 0.35
_ENTITY_CANDIDATE_LIMIT = 100
_MAX_ENTITY_PHRASES = 40
_MAX_ENTITY_NGRAM = 4
_SQL_IN_CHUNK = 400
_T = TypeVar("_T")


class EmbeddingProvider(Protocol):
    def embed(self, text: str) -> list[float] | None: ...


def _chunks(items: Sequence[_T], size: int = _SQL_IN_CHUNK) -> Iterator[Sequence[_T]]:
    for start in range(0, len(items), size):
        yield items[start : start + size]


def _parse_json_dict(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    parsed = json.loads(raw)
    return dict(parsed) if isinstance(parsed, dict) else {}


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


def _extract_query_tokens(query: str) -> list[str]:
    cleaned = preserve_zwnj(query or "")
    seen: set[str] = set()
    tokens: list[str] = []
    for tok in _QUERY_TOKEN_RE.findall(cleaned):
        key = normalize_persian_digits(tok).casefold()
        if key and key not in seen:
            seen.add(key)
            tokens.append(tok)
    return tokens


def _extract_ordered_tokens(query: str) -> list[str]:
    return _QUERY_TOKEN_RE.findall(preserve_zwnj(query or ""))


def _extract_entity_phrases(query: str) -> list[str]:
    """Build bounded 1..4-gram phrases from query tokens for indexed entity lookups."""
    ordered = _extract_ordered_tokens(query)
    seen: set[str] = set()
    phrases: list[str] = []
    for n in range(1, _MAX_ENTITY_NGRAM + 1):
        for i in range(0, len(ordered) - n + 1):
            phrase = " ".join(ordered[i : i + n])
            norm = normalize_persian_digits(phrase).casefold()
            if len(norm) < 3 or norm in seen:
                continue
            seen.add(norm)
            phrases.append(phrase)
            if len(phrases) >= _MAX_ENTITY_PHRASES:
                return phrases
    return phrases


def _build_fts_match_expression(tokens: list[str]) -> str:
    quoted: list[str] = []
    for tok in tokens:
        escaped = tok.replace('"', '""')
        quoted.append(f'"{escaped}"')
    return " OR ".join(quoted)


def _escape_like(text: str) -> str:
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _parse_utc(iso_text: str) -> datetime | None:
    if not iso_text:
        return None
    try:
        dt = datetime.fromisoformat(iso_text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _cosine_similarity(left: list[float], right: list[float]) -> float | None:
    if not left or len(left) != len(right):
        return None
    dot = 0.0
    norm_l = 0.0
    norm_r = 0.0
    for a, b in zip(left, right):
        if not (
            isinstance(a, (int, float))
            and isinstance(b, (int, float))
            and not isinstance(a, bool)
            and not isinstance(b, bool)
            and math.isfinite(float(a))
            and math.isfinite(float(b))
        ):
            return None
        fa = float(a)
        fb = float(b)
        dot += fa * fb
        norm_l += fa * fa
        norm_r += fb * fb
    if norm_l <= 0.0 or norm_r <= 0.0:
        return None
    return dot / (math.sqrt(norm_l) * math.sqrt(norm_r))


def _filter_sql_clauses(
    cat_set: set[str] | None,
    prov_set: set[str] | None,
    include_invalid: bool,
    table_alias: str = "m",
) -> tuple[list[str], list[Any]]:
    clauses: list[str] = []
    params: list[Any] = []
    if not include_invalid:
        clauses.append(f"{table_alias}.valid = 1")
    if cat_set is not None:
        if not cat_set:
            clauses.append("0 = 1")
        else:
            placeholders = ", ".join("?" for _ in cat_set)
            clauses.append(f"{table_alias}.category IN ({placeholders})")
            params.extend(sorted(cat_set))
    if prov_set is not None:
        if not prov_set:
            clauses.append("0 = 1")
        else:
            placeholders = ", ".join("?" for _ in prov_set)
            clauses.append(f"{table_alias}.provenance IN ({placeholders})")
            params.extend(sorted(prov_set))
    return clauses, params


def _append_unique(target: list[str], value: str) -> None:
    if value not in target:
        target.append(value)


def _hydrate_memories(
    conn: sqlite3.Connection,
    memory_ids: Sequence[str],
    filter_sql: str,
    filter_params: list[Any],
    candidates: dict[str, MemoryRecord],
    limit: int | None = None,
) -> None:
    missing = [mid for mid in memory_ids if mid not in candidates]
    if not missing:
        return
    if limit is not None and limit > 0 and len(missing) > limit:
        # Order by pinned/recency across the missing set before capping.
        placeholders = ", ".join("?" for _ in missing)
        if len(missing) <= _SQL_IN_CHUNK:
            sql = f"""
                SELECT m.*
                FROM memories m
                WHERE m.id IN ({placeholders})
                {filter_sql}
                ORDER BY m.pinned DESC, m.updated_at DESC, m.id ASC
                LIMIT ?
            """
            for row in conn.execute(sql, [*missing, *filter_params, limit]).fetchall():
                mem = _row_to_memory(row)
                candidates[mem.id] = mem
            return
    for batch in _chunks(missing):
        placeholders = ", ".join("?" for _ in batch)
        sql = f"""
            SELECT m.*
            FROM memories m
            WHERE m.id IN ({placeholders})
            {filter_sql}
        """
        for row in conn.execute(sql, [*batch, *filter_params]).fetchall():
            mem = _row_to_memory(row)
            candidates[mem.id] = mem


class HybridRetriever:
    """Hybrid memory retriever combining FTS5 BM25, bounded substring fallback, entity graph, and optional vectors."""

    def __init__(
        self,
        db: JarvisDatabase,
        clock: Clock,
        graph: EntityGraph | None = None,
        embedding_provider: EmbeddingProvider | None = None,
    ) -> None:
        self.db = db
        self.clock = clock
        self.graph = graph if graph is not None else EntityGraph(db, clock)
        self.embedding_provider = embedding_provider

    def _safe_embed_query(self, query: str) -> list[float] | None:
        if self.embedding_provider is None or not query.strip():
            return None
        try:
            vec = self.embedding_provider.embed(query)
        except Exception:
            return None
        if not vec:
            return None
        return list(vec)

    def _collect_entity_matches_in_tx(
        self,
        conn: sqlite3.Connection,
        query: str,
        explicit_keys: list[str],
    ) -> dict[str, list[str]]:
        matched_mem_entities: dict[str, list[str]] = {}
        seen_keys: set[str] = set()
        search_keys: list[str] = []
        for raw_key in [*explicit_keys, *extract_jira_keys(query)]:
            key = (raw_key or "").strip()
            if key and key not in seen_keys:
                seen_keys.add(key)
                search_keys.append(key)

        entities_by_id: dict[str, str] = {}

        # Indexed batched lookup on entities(external_key).
        for batch in _chunks(search_keys):
            placeholders = ", ".join("?" for _ in batch)
            rows = conn.execute(
                f"""
                SELECT id, canonical_name, external_key
                FROM entities
                WHERE external_key IN ({placeholders})
                ORDER BY created_at ASC, id ASC
                """,
                list(batch),
            ).fetchall()
            for row in rows:
                ext_key = (
                    str(row["external_key"])
                    if row["external_key"] is not None
                    else None
                )
                entities_by_id[str(row["id"])] = ext_key or str(row["canonical_name"])

        # Indexed batched exact-phrase lookup on entities(canonical_name COLLATE NOCASE).
        query_cf = normalize_persian_digits(preserve_zwnj(query or "")).casefold()
        phrases = _extract_entity_phrases(query)
        if query_cf and phrases:
            seen_candidates: dict[str, sqlite3.Row] = {}
            for batch in _chunks(phrases):
                placeholders = ", ".join("?" for _ in batch)
                rows = conn.execute(
                    f"""
                    SELECT id, canonical_name, external_key
                    FROM entities
                    WHERE canonical_name COLLATE NOCASE IN ({placeholders})
                    LIMIT ?
                    """,
                    [*batch, _ENTITY_CANDIDATE_LIMIT],
                ).fetchall()
                for row in rows:
                    ent_id = str(row["id"])
                    if ent_id not in seen_candidates:
                        seen_candidates[ent_id] = row
                        if len(seen_candidates) >= _ENTITY_CANDIDATE_LIMIT:
                            break
                if len(seen_candidates) >= _ENTITY_CANDIDATE_LIMIT:
                    break

            for ent_id, row in seen_candidates.items():
                if ent_id in entities_by_id:
                    continue
                name_cf = normalize_persian_digits(
                    str(row["canonical_name"])
                ).casefold()
                if len(name_cf) >= 3 and re.search(
                    rf"(?<!\w){re.escape(name_cf)}(?!\w)", query_cf
                ):
                    ext_key = (
                        str(row["external_key"])
                        if row["external_key"] is not None
                        else None
                    )
                    entities_by_id[ent_id] = ext_key or str(row["canonical_name"])

        if not entities_by_id:
            return matched_mem_entities

        # Batched 1-hop expansion via idx_entity_links_src / idx_entity_links_dst.
        seed_ids = list(entities_by_id)
        labels_by_entity: dict[str, list[str]] = {
            ent_id: [label] for ent_id, label in entities_by_id.items()
        }
        for batch in _chunks(seed_ids, size=_SQL_IN_CHUNK // 2):
            placeholders = ", ".join("?" for _ in batch)
            link_rows = conn.execute(
                f"""
                SELECT src_entity_id, dst_entity_id
                FROM entity_links
                WHERE src_entity_id IN ({placeholders})
                   OR dst_entity_id IN ({placeholders})
                """,
                [*batch, *batch],
            ).fetchall()
            for row in link_rows:
                src_id = str(row["src_entity_id"])
                dst_id = str(row["dst_entity_id"])
                if src_id in entities_by_id:
                    _append_unique(
                        labels_by_entity.setdefault(dst_id, []),
                        entities_by_id[src_id],
                    )
                if dst_id in entities_by_id:
                    _append_unique(
                        labels_by_entity.setdefault(src_id, []),
                        entities_by_id[dst_id],
                    )

        # Batched memory lookup via idx_memory_entities_entity.
        expanded_ids = sorted(labels_by_entity)
        for batch in _chunks(expanded_ids):
            placeholders = ", ".join("?" for _ in batch)
            mem_rows = conn.execute(
                f"""
                SELECT DISTINCT memory_id, entity_id
                FROM memory_entities
                WHERE entity_id IN ({placeholders})
                """,
                list(batch),
            ).fetchall()
            for row in mem_rows:
                mem_id = str(row["memory_id"])
                ent_id = str(row["entity_id"])
                target_labels = matched_mem_entities.setdefault(mem_id, [])
                for label in labels_by_entity.get(ent_id, ()):
                    _append_unique(target_labels, label)

        return matched_mem_entities

    def search(
        self,
        query: str,
        categories: Iterable[str] | None = None,
        entity_keys: Iterable[str] | None = None,
        provenance_filter: Iterable[str] | None = None,
        include_invalid: bool = False,
        limit: int = 10,
    ) -> list[MemorySearchHit]:
        if limit <= 0:
            return []

        cat_set = set(categories) if categories is not None else None
        prov_set = set(provenance_filter) if provenance_filter is not None else None
        explicit_keys = list(entity_keys) if entity_keys is not None else []
        clean_query = preserve_zwnj(query or "")
        tokens = _extract_query_tokens(clean_query)
        non_trivial_tokens = [tok for tok in tokens if len(tok) >= 2]

        if not clean_query and not explicit_keys and cat_set is None and prov_set is None:
            return []

        # Embed before acquiring the DB lock so slow providers never block transactions.
        query_vec = self._safe_embed_query(clean_query)
        now_utc = self.clock.now_utc()

        candidates: dict[str, MemoryRecord] = {}
        fts_scores: dict[str, float] = {}
        substring_scores: dict[str, float] = {}
        vector_scores: dict[str, float] = {}

        filter_clauses, filter_params = _filter_sql_clauses(
            cat_set, prov_set, include_invalid, table_alias="m"
        )
        filter_sql = f"AND {' AND '.join(filter_clauses)}" if filter_clauses else ""

        with self.db.transaction() as conn:
            # 1. Batched entity-graph resolution & 1-hop expansion.
            entity_matches = self._collect_entity_matches_in_tx(
                conn, clean_query, explicit_keys
            )

            # 2. SQLite FTS5 BM25 search.
            fts_hit_count = 0
            if tokens:
                match_expr = _build_fts_match_expression(tokens)
                fts_limit = max(int(limit) * 5, 50)
                fts_sql = f"""
                    SELECT m.*, bm25(memories_fts, 0.0, 2.0, 1.0, 0.0) AS rank
                    FROM memories_fts
                    JOIN memories m ON m.id = memories_fts.memory_id
                    WHERE memories_fts MATCH ?
                    {filter_sql}
                    ORDER BY rank ASC
                    LIMIT ?
                """
                fts_rows = conn.execute(
                    fts_sql, [match_expr, *filter_params, fts_limit]
                ).fetchall()
                fts_hit_count = len(fts_rows)
                for row in fts_rows:
                    mem = _row_to_memory(row)
                    candidates[mem.id] = mem
                    raw_bm25 = max(0.0, -float(row["rank"] or 0.0))
                    fts_scores[mem.id] = 0.35 + 0.65 * (raw_bm25 / (1.0 + raw_bm25))

                # 3. Bounded substring/LIKE fallback only when FTS5 returned < limit
                # and the query contains non-trivial tokens.
                if fts_hit_count < limit and non_trivial_tokens:
                    like_limit = max(int(limit) * 5, 50)
                    like_clauses = [
                        "(m.title LIKE ? ESCAPE '\\' OR m.content LIKE ? ESCAPE '\\')"
                        for _ in non_trivial_tokens
                    ]
                    like_params: list[Any] = []
                    for tok in non_trivial_tokens:
                        escaped = f"%{_escape_like(tok)}%"
                        like_params.extend([escaped, escaped])
                    where_parts = [f"({' OR '.join(like_clauses)})", *filter_clauses]
                    sub_sql = f"""
                        SELECT m.id, m.title, m.content
                        FROM memories m
                        WHERE {' AND '.join(where_parts)}
                        ORDER BY m.pinned DESC, m.updated_at DESC, m.id ASC
                        LIMIT ?
                    """
                    sub_rows = conn.execute(
                        sub_sql, [*like_params, *filter_params, like_limit]
                    ).fetchall()
                    norm_tokens = [
                        normalize_persian_digits(tok).casefold()
                        for tok in non_trivial_tokens
                    ]
                    sub_ranked: list[tuple[float, str]] = []
                    for row in sub_rows:
                        mem_id = str(row["id"])
                        if mem_id in fts_scores:
                            continue
                        haystack = normalize_persian_digits(
                            f"{row['title']} {row['content']}"
                        ).casefold()
                        hit_count = sum(1 for tok in norm_tokens if tok in haystack)
                        if hit_count > 0:
                            sub_ranked.append(
                                (0.35 * (hit_count / len(norm_tokens)), mem_id)
                            )
                    sub_ranked.sort(key=lambda item: item[0], reverse=True)
                    top_sub = sub_ranked[:like_limit]
                    for score_val, mem_id in top_sub:
                        substring_scores[mem_id] = score_val
                    _hydrate_memories(
                        conn,
                        [mem_id for _, mem_id in top_sub],
                        filter_sql,
                        filter_params,
                        candidates,
                    )

            # 4. Hydrate entity-graph expanded candidates.
            entity_limit = max(int(limit) * 5, 50)
            _hydrate_memories(
                conn,
                list(entity_matches),
                filter_sql,
                filter_params,
                candidates,
                limit=entity_limit,
            )

            # 5. Optional vector cosine similarity: minimal scan, strictly positive only, top-K hydration.
            if query_vec is not None:
                emb_sql = f"""
                    SELECT e.memory_id, e.vector_json
                    FROM memory_embeddings e
                    JOIN memories m ON m.id = e.memory_id
                    WHERE 1 = 1
                    {filter_sql}
                """
                emb_rows = conn.execute(emb_sql, filter_params).fetchall()
                positive_vec_hits: list[tuple[float, str]] = []
                for row in emb_rows:
                    try:
                        stored_vec = json.loads(row["vector_json"])
                    except (TypeError, ValueError):
                        continue
                    if not isinstance(stored_vec, list):
                        continue
                    cos_sim = _cosine_similarity(query_vec, stored_vec)
                    if cos_sim is None or cos_sim <= 0.0:
                        continue
                    positive_vec_hits.append((cos_sim, str(row["memory_id"])))
                positive_vec_hits.sort(key=lambda item: item[0], reverse=True)
                vec_top_k = max(int(limit) * 4, 20)
                top_vec = positive_vec_hits[:vec_top_k]
                for cos_sim, mem_id in top_vec:
                    vector_scores[mem_id] = cos_sim * 0.9
                _hydrate_memories(
                    conn,
                    [mem_id for _, mem_id in top_vec],
                    filter_sql,
                    filter_params,
                    candidates,
                )

            # 6. Pure filter browse when no query text and no entity_keys were supplied.
            if not clean_query and not explicit_keys and (
                cat_set is not None or prov_set is not None
            ):
                where_sql = f"WHERE {' AND '.join(filter_clauses)}" if filter_clauses else ""
                browse_sql = f"""
                    SELECT m.*
                    FROM memories m
                    {where_sql}
                    ORDER BY m.pinned DESC, m.updated_at DESC, m.id ASC
                    LIMIT ?
                """
                browse_rows = conn.execute(
                    browse_sql, [*filter_params, max(int(limit) * 5, 50)]
                ).fetchall()
                for row in browse_rows:
                    mem = _row_to_memory(row)
                    candidates.setdefault(mem.id, mem)

        hits: list[MemorySearchHit] = []
        for mem_id, mem in candidates.items():
            score = 0.0
            reasons: list[str] = []
            matched_entities: list[str] = []

            if mem_id in fts_scores:
                score += fts_scores[mem_id]
                _append_unique(reasons, "fts5")
            if mem_id in substring_scores:
                score += substring_scores[mem_id]
                _append_unique(reasons, "substring")
            if mem_id in entity_matches:
                matched_entities = list(entity_matches[mem_id])
                score += min(0.85, 0.55 + 0.15 * max(0, len(matched_entities) - 1))
                _append_unique(reasons, "entity_graph")
            if mem_id in vector_scores:
                score += vector_scores[mem_id]
                _append_unique(reasons, "vector")

            # Recency boost (smooth exponential decay, 30-day scale).
            updated_dt = _parse_utc(mem.updated_at) or _parse_utc(mem.created_at)
            if updated_dt is None:
                age_days = 0.0
            else:
                age_days = max(0.0, (now_utc - updated_dt).total_seconds() / 86400.0)
            score += 0.15 * math.exp(-age_days / 30.0)

            # Source confidence weight.
            score += 0.15 * max(0.0, min(1.0, mem.confidence))

            # Pinned boost (+0.35).
            if mem.pinned:
                score += _PINNED_BOOST
                _append_unique(reasons, "pinned")

            hits.append(
                MemorySearchHit(
                    memory=mem,
                    score=score,
                    match_reasons=reasons,
                    matched_entities=matched_entities,
                )
            )

        hits.sort(
            key=lambda h: (h.score, h.memory.pinned, h.memory.updated_at),
            reverse=True,
        )
        return hits[:limit]
