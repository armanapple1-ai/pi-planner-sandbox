from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
import time
import unittest

from jarvis.core.clock import SimulatedClock
from jarvis.core.errors import JarvisError, REVISION_CONFLICT
from jarvis.storage.database import JarvisDatabase

from jarvis.memory.graph import EntityGraph
from jarvis.memory.models import (
    ENTITY_TYPES,
    MEMORY_CATEGORIES,
    PROVENANCE_KINDS,
    EntityLink,
    EntityRecord,
    MemoryRecord,
    MemorySearchHit,
)
from jarvis.memory.retrieval import HybridRetriever
from jarvis.memory.store import MemoryStore


class _FakeEmbeddingProvider:
    """Deterministic bag-of-concepts embedding provider for tests."""

    def __init__(self, vectors: dict[str, list[float] | None]) -> None:
        self._vectors = vectors

    def embed(self, text: str) -> list[float] | None:
        return self._vectors.get(text)


class _RaisingEmbeddingProvider:
    def embed(self, text: str) -> list[float] | None:
        raise RuntimeError("embedding service offline")


class TestMemory(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmpdir.cleanup)
        self.data_dir = Path(self._tmpdir.name)
        self.clock = SimulatedClock(
            datetime(2026, 12, 22, 9, 0, 0, tzinfo=timezone.utc)
        )
        self.db = JarvisDatabase(self.data_dir / "jarvis.db", clock=self.clock)
        self.addCleanup(self.db.close)
        self.graph = EntityGraph(self.db, self.clock)
        self.store = MemoryStore(self.db, self.clock, graph=self.graph)
        self.retriever = HybridRetriever(self.db, self.clock, graph=self.graph)

    def test_all_five_memory_categories_and_provenance_validation(self) -> None:
        self.assertEqual(
            MEMORY_CATEGORIES,
            frozenset({"episodic", "semantic", "commitment", "decision", "procedural"}),
        )
        self.assertEqual(
            PROVENANCE_KINDS,
            frozenset(
                {
                    "explicit_fact",
                    "ai_interpretation",
                    "prediction",
                    "assumption",
                    "user_confirmed",
                }
            ),
        )
        self.assertEqual(
            ENTITY_TYPES,
            frozenset(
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
            ),
        )

        created_ids: dict[str, str] = {}
        categories_and_provenances = [
            ("episodic", "explicit_fact"),
            ("semantic", "user_confirmed"),
            ("commitment", "ai_interpretation"),
            ("decision", "prediction"),
            ("procedural", "assumption"),
        ]
        for category, provenance in categories_and_provenances:
            rec = self.store.add_memory(
                category=category,
                title=f"Title for {category}",
                content=f"Content stored with {provenance}",
                provenance=provenance,
                confidence=0.82,
                source_ref=f"ref:{category}",
                metadata={"tag": category},
            )
            self.assertIsInstance(rec, MemoryRecord)
            self.assertEqual(rec.category, category)
            self.assertEqual(rec.provenance, provenance)
            self.assertTrue(rec.valid)
            self.assertFalse(rec.pinned)
            self.assertEqual(rec.revision, 1)
            self.assertIsNone(rec.superseded_by)
            as_dict = rec.to_dict()
            self.assertEqual(as_dict["id"], rec.id)
            self.assertEqual(as_dict["metadata"], {"tag": category})
            created_ids[category] = rec.id

        for category, mem_id in created_ids.items():
            loaded = self.store.get_memory(mem_id)
            self.assertIsNotNone(loaded)
            assert loaded is not None
            self.assertEqual(loaded.category, category)
            listed = self.store.list_memories(category=category)
            self.assertEqual([m.id for m in listed], [mem_id])

        self.assertEqual(len(self.store.list_memories()), 5)

        with self.assertRaises(JarvisError):
            self.store.add_memory(
                category="nonexistent",
                title="Bad category",
                content="Should fail",
            )

        with self.assertRaises(JarvisError):
            self.store.add_memory(
                category="semantic",
                title="Bad provenance",
                content="Should fail",
                provenance="rumor",
            )

        with self.assertRaises(JarvisError):
            self.store.update_memory(
                created_ids["semantic"],
                provenance="unverified_guess",
            )

        with self.assertRaises(JarvisError):
            self.graph.upsert_entity("unknown_type", "Something")

        with self.assertRaises(JarvisError):
            self.store.add_memory(
                category="semantic",
                title="Bad confidence",
                content="Should fail",
                confidence=1.5,
            )

        with self.assertRaises(JarvisError):
            self.store.add_memory(
                category="semantic",
                title="NaN confidence",
                content="Should fail",
                confidence=float("nan"),
            )

    def test_commitment_and_superseding_decision_memory(self) -> None:
        commitment = self.store.add_commitment(
            responsible_person="Ali Rezaei",
            deliverable="Publish API migration checklist",
            deadline_utc="2026-12-25T12:00:00+00:00",
            source_ref="email:msg-101",
            direction="from_other",
            status="open",
            evidence_of_completion="Confluence link shared in thread",
            confidence=0.88,
            follow_up_policy={"remind_before_hours": 24},
        )
        self.assertEqual(commitment.category, "commitment")
        self.assertEqual(commitment.source_ref, "email:msg-101")
        self.assertEqual(commitment.metadata["responsible_person"], "Ali Rezaei")
        self.assertEqual(
            commitment.metadata["deliverable"], "Publish API migration checklist"
        )
        self.assertEqual(
            commitment.metadata["deadline_utc"], "2026-12-25T12:00:00+00:00"
        )
        self.assertEqual(commitment.metadata["direction"], "from_other")
        self.assertEqual(commitment.metadata["status"], "open")
        self.assertEqual(
            commitment.metadata["evidence_of_completion"],
            "Confluence link shared in thread",
        )
        self.assertEqual(
            commitment.metadata["follow_up_policy"], {"remind_before_hours": 24}
        )

        # Person entity auto-linked.
        people = self.graph.find_by_name("Ali Rezaei", entity_type="person")
        self.assertEqual(len(people), 1)
        self.assertIn(commitment.id, self.graph.memories_for_entity(people[0].id))

        d1 = self.store.add_decision(
            decision_text="Freeze schema changes until Friday",
            decision_date="2026-12-20",
            participants=["Ali Rezaei", "Sara"],
            reasoning="Stabilize beta release",
            related_projects=["Framework"],
            supporting_refs=["meeting:m-1"],
        )
        self.clock.advance(hours=2)
        d2 = self.store.add_decision(
            decision_text="Allow additive migrations before Friday with review",
            decision_date="2026-12-22",
            participants=["Ali Rezaei", "Sara", "Lead"],
            reasoning="Security audit requires an extra column",
            related_projects=["Framework"],
            supporting_refs=["meeting:m-2"],
            supersedes_id=d1.id,
        )

        reloaded_d1 = self.store.get_memory(d1.id)
        reloaded_d2 = self.store.get_memory(d2.id)
        self.assertIsNotNone(reloaded_d1)
        self.assertIsNotNone(reloaded_d2)
        assert reloaded_d1 is not None and reloaded_d2 is not None
        self.assertFalse(reloaded_d1.valid)
        self.assertEqual(reloaded_d1.superseded_by, d2.id)
        self.assertGreater(reloaded_d1.revision, d1.revision)
        self.assertTrue(reloaded_d2.valid)
        self.assertEqual(reloaded_d2.metadata["supersedes_id"], d1.id)
        self.assertEqual(reloaded_d2.metadata["participants"], ["Ali Rezaei", "Sara", "Lead"])
        self.assertEqual(reloaded_d2.metadata["related_projects"], ["Framework"])
        self.assertEqual(reloaded_d2.metadata["supporting_refs"], ["meeting:m-2"])

        valid_decisions = self.store.list_memories(category="decision")
        self.assertEqual([d.id for d in valid_decisions], [d2.id])
        all_decisions = self.store.list_memories(category="decision", include_invalid=True)
        self.assertEqual({d.id for d in all_decisions}, {d1.id, d2.id})

        with self.assertRaises(JarvisError):
            self.store.add_decision(
                decision_text="Orphan supersede",
                decision_date="2026-12-22",
                participants=["Ali"],
                supersedes_id="mem_does_not_exist",
            )

    def test_entity_graph_relationships_and_hop_retrieval(self) -> None:
        person = self.graph.upsert_entity(
            "person", "Sara Mohammadi", external_key="sara@company.invalid"
        )
        issue = self.graph.upsert_entity(
            "jira_issue", "Framework Gateway Cutover", external_key="DEV-1004"
        )
        decision_entity = self.graph.upsert_entity(
            "decision", "Cutover Timing Decision", external_key="dec:cutover-1"
        )
        self.assertIsInstance(person, EntityRecord)
        self.assertEqual(person.to_dict()["external_key"], "sara@company.invalid")

        link1 = self.graph.link_entities(
            person.id, "owns", issue.id, source_ref="email:1"
        )
        link2 = self.graph.link_entities(
            issue.id, "governed_by", decision_entity.id, source_ref="meeting:7"
        )
        self.assertIsInstance(link1, EntityLink)
        self.assertEqual(link1.to_dict()["rel_type"], "owns")

        # Idempotent link creation.
        link1_dup = self.graph.link_entities(
            person.id, "owns", issue.id, source_ref="email:2"
        )
        self.assertEqual(link1_dup.id, link1.id)

        # Outgoing and incoming neighbors.
        issue_neighbors = self.graph.neighbors(issue.id)
        neighbor_ids = {ent.id for _, ent in issue_neighbors}
        self.assertEqual(neighbor_ids, {person.id, decision_entity.id})
        gov_neighbors = self.graph.neighbors(issue.id, rel_type="governed_by")
        self.assertEqual([ent.id for _, ent in gov_neighbors], [decision_entity.id])
        self.assertEqual([lnk.id for lnk, _ in gov_neighbors], [link2.id])

        # find_by_key.
        found_issues = self.graph.find_by_key("DEV-1004")
        self.assertEqual([e.id for e in found_issues], [issue.id])

        # Decision memory deliberately omits "DEV-1004" from title and content.
        decision_mem = self.store.add_memory(
            category="decision",
            title="Shift production window to Sunday morning",
            content="Wait for final load-test approval before switching traffic.",
            provenance="user_confirmed",
            confidence=0.95,
        )
        self.graph.link_memory_entity(decision_mem.id, decision_entity.id, role="subject")
        self.assertIn(decision_mem.id, self.graph.memories_for_entity(issue.id))

        hits = self.retriever.search(
            query="production window",
            entity_keys=["DEV-1004"],
        )
        self.assertTrue(hits)
        self.assertIsInstance(hits[0], MemorySearchHit)
        self.assertEqual(hits[0].memory.id, decision_mem.id)
        self.assertIn("entity_graph", hits[0].match_reasons)
        self.assertIn("DEV-1004", hits[0].matched_entities)
        hit_dict = hits[0].to_dict()
        self.assertEqual(hit_dict["memory"]["id"], decision_mem.id)

        # Also works with empty query text when entity_keys is provided.
        key_only_hits = self.retriever.search(query="", entity_keys=["DEV-1004"])
        self.assertEqual([h.memory.id for h in key_only_hits], [decision_mem.id])
        self.assertIn("entity_graph", key_only_hits[0].match_reasons)

    def test_hybrid_retrieval_without_embeddings_english_and_persian(self) -> None:
        m_en = self.store.add_memory(
            category="episodic",
            title="Database failover rehearsal",
            content="Primary replica promotion completed in forty seconds during drill.",
        )
        m_fa = self.store.add_memory(
            category="semantic",
            title="بررسی ظرفیت تیم Framework",
            content="ظرفیت‌های اسپرینت بعدی با تمرکز بر پایداری برنامه‌ریزی شد.",
        )
        m_jira = self.store.add_memory(
            category="episodic",
            title="DEV-1004 status update",
            content='DEV-1004: "blocked?" waiting on upstream firewall ticket.',
        )

        # English FTS5 search with embedding_provider=None.
        en_hits = self.retriever.search("replica promotion drill")
        self.assertTrue(en_hits)
        self.assertEqual(en_hits[0].memory.id, m_en.id)
        self.assertIn("fts5", en_hits[0].match_reasons)

        # Persian FTS5 search.
        fa_hits = self.retriever.search("بررسی ظرفیت تیم Framework")
        self.assertTrue(fa_hits)
        self.assertEqual(fa_hits[0].memory.id, m_fa.id)
        self.assertIn("fts5", fa_hits[0].match_reasons)

        # Persian morphological / partial substring fallback ("برنامه" vs "برنامه‌ریزی", "ظرفیت" vs "ظرفیت‌های").
        morph_hits = self.retriever.search("ظرفیت‌ها")
        self.assertTrue(any(h.memory.id == m_fa.id for h in morph_hits))

        # FTS5 special characters must never raise syntax errors.
        special_hits = self.retriever.search('DEV-1004: "blocked?"')
        self.assertTrue(special_hits)
        self.assertEqual(special_hits[0].memory.id, m_jira.id)

        # Reserved FTS5 keywords and pure punctuation must never crash.
        self.assertEqual(self.retriever.search('--- : "" *** ()'), [])
        kw_hits = self.retriever.search("NOT OR AND NEAR")
        self.assertIsInstance(kw_hits, list)

    def test_optional_vector_embedding_boost(self) -> None:
        m_semantic = self.store.add_memory(
            category="semantic",
            title="Quarterly infrastructure budget",
            content="Cloud spending cap approved for Q1 expansion.",
            confidence=0.8,
        )
        m_unrelated = self.store.add_memory(
            category="semantic",
            title="Office coffee supplier",
            content="Switch espresso beans vendor next month.",
            confidence=0.8,
        )

        self.store.save_embedding(m_semantic.id, "fake-v1", [0.99, 0.1, 0.0])
        self.store.save_embedding(m_unrelated.id, "fake-v1", [0.0, 0.05, 0.99])

        provider = _FakeEmbeddingProvider(
            {
                "server cost ceiling": [1.0, 0.08, 0.0],
                "returns none": None,
                "wrong dim": [1.0, 0.0],
            }
        )
        vec_retriever = HybridRetriever(
            self.db, self.clock, graph=self.graph, embedding_provider=provider
        )
        hits = vec_retriever.search("server cost ceiling")
        self.assertEqual(hits[0].memory.id, m_semantic.id)
        self.assertIn("vector", hits[0].match_reasons)
        self.assertGreater(hits[0].score, hits[1].score if len(hits) > 1 else 0.0)

        # Returning None or mismatched dimensions skips vector scoring gracefully.
        self.assertIsInstance(vec_retriever.search("returns none"), list)
        self.assertIsInstance(vec_retriever.search("wrong dim"), list)

        # Provider errors are skipped gracefully.
        resilient = HybridRetriever(
            self.db,
            self.clock,
            graph=self.graph,
            embedding_provider=_RaisingEmbeddingProvider(),
        )
        fallback_hits = resilient.search("infrastructure budget")
        self.assertEqual(fallback_hits[0].memory.id, m_semantic.id)

        # Saving embedding for unknown memory fails cleanly.
        with self.assertRaises(JarvisError):
            self.store.save_embedding("mem_missing", "fake-v1", [1.0, 0.0])

    def test_pin_update_revision_conflict_and_consolidate_duplicates(self) -> None:
        m_unpinned = self.store.add_memory(
            category="procedural",
            title="Weekly release checklist",
            content="Run database migrations and smoke tests before deploy.",
            confidence=0.8,
        )
        m_pinned = self.store.add_memory(
            category="procedural",
            title="Weekly release checklist",
            content="Run database migrations and smoke tests before deploy.",
            confidence=0.8,
        )
        # Keep second one un-consolidated for pinning test by pinning a slightly distinct one.
        m_pin_distinct = self.store.add_memory(
            category="procedural",
            title="Deployment release checklist",
            content="Verify smoke tests and rollback tags prior to deploy.",
            confidence=0.8,
        )
        pinned_rec = self.store.pin_memory(m_pin_distinct.id, pinned=True)
        self.assertTrue(pinned_rec.pinned)
        self.assertEqual(pinned_rec.revision, 2)

        # Verify exact +0.35 pinned boost on identical content.
        hits_before = self.retriever.search("release checklist smoke tests deploy")
        score_map_before = {h.memory.id: h.score for h in hits_before}
        self.store.pin_memory(m_unpinned.id, pinned=True)
        hits_after = self.retriever.search("release checklist smoke tests deploy")
        score_map_after = {h.memory.id: h.score for h in hits_after}
        self.assertAlmostEqual(
            score_map_after[m_unpinned.id] - score_map_before[m_unpinned.id],
            0.35,
            places=5,
        )
        self.assertIn(
            "pinned",
            next(h.match_reasons for h in hits_after if h.memory.id == m_unpinned.id),
        )

        # Unpin so duplicate consolidation picks cleanly.
        self.store.pin_memory(m_unpinned.id, pinned=False)

        # Update increments revision and rejects stale expected_revision with REVISION_CONFLICT.
        updated = self.store.update_memory(
            m_pin_distinct.id,
            title="Deployment release checklist v2",
            expected_revision=2,
        )
        self.assertEqual(updated.revision, 3)
        with self.assertRaises(JarvisError) as ctx:
            self.store.update_memory(
                m_pin_distinct.id,
                title="Stale overwrite",
                expected_revision=2,
            )
        self.assertEqual(ctx.exception.code, REVISION_CONFLICT)

        # Distinct commitments with only one differing critical word must NOT merge.
        c_api = self.store.add_memory(
            category="commitment",
            title="Commitment: Ali delivers API spec",
            content="Ali delivers API spec by Monday morning.",
        )
        c_ui = self.store.add_memory(
            category="commitment",
            title="Commitment: Ali delivers UI spec",
            content="Ali delivers UI spec by Monday morning.",
        )
        # Same category near-duplicate MUST consolidate.
        pairs = self.store.consolidate_duplicates(
            category="procedural", similarity_threshold=0.88
        )
        self.assertEqual(len(pairs), 1)
        dup_id, canon_id = pairs[0]
        self.assertEqual({dup_id, canon_id}, {m_unpinned.id, m_pinned.id})
        dup_rec = self.store.get_memory(dup_id)
        self.assertIsNotNone(dup_rec)
        assert dup_rec is not None
        self.assertFalse(dup_rec.valid)
        self.assertEqual(dup_rec.superseded_by, canon_id)

        # Verify distinct commitments stayed untouched.
        commitment_pairs = self.store.consolidate_duplicates(
            category="commitment", similarity_threshold=0.88
        )
        self.assertEqual(commitment_pairs, [])
        self.assertTrue(self.store.get_memory(c_api.id).valid)  # type: ignore[union-attr]
        self.assertTrue(self.store.get_memory(c_ui.id).valid)  # type: ignore[union-attr]

    def test_delete_memory_purges_all_indexes(self) -> None:
        unique_term = "zephyrquartz991"
        mem = self.store.add_memory(
            category="semantic",
            title=f"Secret note {unique_term}",
            content=f"Details containing {unique_term} and DEV-990011.",
            entities=[("jira_issue", "Secret Ticket", "DEV-990011")],
        )
        self.store.save_embedding(mem.id, "fake-v1", [0.4, 0.5, 0.6])

        # Confirm searchable and present in every table/index.
        hits_before = self.retriever.search(unique_term, entity_keys=["DEV-990011"])
        self.assertEqual([h.memory.id for h in hits_before], [mem.id])

        deleted = self.store.delete_memory(mem.id)
        self.assertTrue(deleted)
        self.assertFalse(self.store.delete_memory(mem.id))

        self.assertIsNone(self.store.get_memory(mem.id))
        with self.db.transaction() as conn:
            self.assertEqual(
                conn.execute(
                    "SELECT COUNT(*) FROM memories_fts WHERE memory_id = ?", (mem.id,)
                ).fetchone()[0],
                0,
            )
            self.assertEqual(
                conn.execute(
                    "SELECT COUNT(*) FROM memory_embeddings WHERE memory_id = ?",
                    (mem.id,),
                ).fetchone()[0],
                0,
            )
            self.assertEqual(
                conn.execute(
                    "SELECT COUNT(*) FROM memory_entities WHERE memory_id = ?",
                    (mem.id,),
                ).fetchone()[0],
                0,
            )

        hits_after = self.retriever.search(unique_term, entity_keys=["DEV-990011"])
        self.assertEqual(hits_after, [])

    def test_entity_deduplication_and_bidirectional_neighbors(self) -> None:
        e1 = self.graph.upsert_entity(
            "jira_issue", "Gateway Fix", external_key="DEV-100", metadata={"prio": "P1"}
        )
        e2 = self.graph.upsert_entity(
            "jira_issue",
            "Gateway Fix Updated",
            external_key="DEV-100",
            metadata={"team": "Framework"},
        )
        self.assertEqual(e1.id, e2.id)
        self.assertEqual(e2.metadata, {"prio": "P1", "team": "Framework"})

        p1 = self.graph.upsert_entity("person", "Ali Rezaei")
        p2 = self.graph.upsert_entity("person", "ali rezaei")
        self.assertEqual(p1.id, p2.id)

        # Unicode case-insensitive dedup without external_key.
        u1 = self.graph.upsert_entity("project", "Müller Platform")
        u2 = self.graph.upsert_entity("project", "müller platform")
        self.assertEqual(u1.id, u2.id)

        # Self-loop should not duplicate in neighbors().
        self.graph.link_entities(e1.id, "relates_to", e1.id)
        self.assertEqual(len(self.graph.neighbors(e1.id)), 1)

        # Same name but different entity_type are distinct.
        t1 = self.graph.upsert_entity("team", "Framework")
        pr1 = self.graph.upsert_entity("project", "Framework")
        self.assertNotEqual(t1.id, pr1.id)
        self.assertEqual(len(self.graph.find_by_name("Framework")), 2)
        self.assertEqual(
            [e.id for e in self.graph.find_by_name("framework", entity_type="team")],
            [t1.id],
        )

    def test_retrieval_filters_recency_and_invalid_exclusion(self) -> None:
        old_mem = self.store.add_memory(
            category="episodic",
            title="Cache timeout tuning",
            content="Timeout set to 30s for API gateway.",
            provenance="assumption",
            confidence=0.8,
        )
        self.clock.advance(days=60)
        new_mem = self.store.add_memory(
            category="episodic",
            title="Cache timeout tuning",
            content="Timeout set to 30s for API gateway.",
            provenance="user_confirmed",
            confidence=0.8,
        )
        inv_mem = self.store.add_memory(
            category="semantic",
            title="Cache timeout tuning",
            content="Timeout set to 30s for API gateway.",
            provenance="user_confirmed",
            confidence=0.9,
        )
        self.store.invalidate_memory(inv_mem.id, reason="Replaced by newer config")

        hits = self.retriever.search("Cache timeout tuning")
        self.assertEqual([h.memory.id for h in hits], [new_mem.id, old_mem.id])

        # Invalid excluded unless include_invalid=True.
        hits_with_inv = self.retriever.search(
            "Cache timeout tuning", include_invalid=True
        )
        self.assertEqual(
            {h.memory.id for h in hits_with_inv}, {new_mem.id, old_mem.id, inv_mem.id}
        )

        # Provenance and category filtering.
        prov_hits = self.retriever.search(
            "Cache timeout tuning", provenance_filter=["assumption"]
        )
        self.assertEqual([h.memory.id for h in prov_hits], [old_mem.id])

        cat_hits = self.retriever.search(
            "Cache timeout tuning", categories=["semantic"], include_invalid=True
        )
        self.assertEqual([h.memory.id for h in cat_hits], [inv_mem.id])

        # Limit respected.
        limited = self.retriever.search("Cache timeout tuning", limit=1)
        self.assertEqual(len(limited), 1)
        self.assertEqual(limited[0].memory.id, new_mem.id)

        # Empty query without filters returns empty list.
        self.assertEqual(self.retriever.search(""), [])

        # Short entity name ("Ali") must not falsely match inside an unrelated word ("validation").
        ali = self.graph.upsert_entity("person", "Ali")
        ali_mem = self.store.add_memory(
            category="episodic",
            title="Weekly check-in",
            content="Met for sprint retrospective.",
        )
        self.graph.link_memory_entity(ali_mem.id, ali.id, role="mentions")
        self.assertEqual(self.retriever.search("validation"), [])
        ali_hits = self.retriever.search("ask ali about retrospective")
        self.assertTrue(any(h.memory.id == ali_mem.id and "entity_graph" in h.match_reasons for h in ali_hits))

    def test_update_resyncs_fts_and_preserves_zwnj(self) -> None:
        zwnj = "\u200c"
        text_with_zwnj = f"برنامه{zwnj}ریزی اسپرینت می‌شود"
        mem = self.store.add_memory(
            category="semantic",
            title="alphaomegaoldterm",
            content=text_with_zwnj,
        )
        self.assertIn(zwnj, mem.content)
        self.assertEqual(len(self.retriever.search("alphaomegaoldterm")), 1)

        updated = self.store.update_memory(
            mem.id,
            title="betagammnewterm",
            content=f"نسخه جدید {text_with_zwnj}",
            metadata={"updated": True},
        )
        self.assertIn(zwnj, updated.content)
        self.assertEqual(updated.metadata, {"updated": True})
        self.assertEqual(self.retriever.search("alphaomegaoldterm"), [])
        new_hits = self.retriever.search("betagammnewterm")
        self.assertEqual([h.memory.id for h in new_hits], [mem.id])

        # Persisted metadata JSON round-trip check.
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT metadata_json FROM memories WHERE id = ?", (mem.id,)
            ).fetchone()
        self.assertEqual(json.loads(row["metadata_json"]), {"updated": True})

    def test_vector_search_excludes_orthogonal_and_negative_embeddings(self) -> None:
        m_pos = self.store.add_memory(
            category="semantic",
            title="Alpha note",
            content="Completely unrelated lexicon.",
            confidence=0.8,
        )
        m_ortho = self.store.add_memory(
            category="semantic",
            title="Beta note",
            content="Orthogonal vector should never surface.",
            confidence=0.95,
            pinned=True,
        )
        m_neg = self.store.add_memory(
            category="semantic",
            title="Gamma note",
            content="Opposite vector should never surface.",
            confidence=0.95,
            pinned=True,
        )
        self.store.save_embedding(m_pos.id, "fake-v1", [0.8, 0.6, 0.0])
        self.store.save_embedding(m_ortho.id, "fake-v1", [0.0, 0.0, 1.0])
        self.store.save_embedding(m_neg.id, "fake-v1", [-1.0, 0.0, 0.0])

        provider = _FakeEmbeddingProvider({"zzznonlexical": [1.0, 0.0, 0.0]})
        vec_retriever = HybridRetriever(
            self.db, self.clock, graph=self.graph, embedding_provider=provider
        )
        hits = vec_retriever.search("zzznonlexical", limit=10)
        self.assertEqual([h.memory.id for h in hits], [m_pos.id])
        self.assertIn("vector", hits[0].match_reasons)

    def test_single_transaction_batched_retrieval_and_scaled_latency(self) -> None:
        # Seed 1,200 memories and 200 entities in one transaction for fast setup.
        now = self.clock.iso_utc()
        with self.db.transaction() as conn:
            mem_rows = []
            fts_rows = []
            for i in range(1200):
                mid = f"mem_scale_{i:04d}"
                title = f"Scale record {i} platform telemetry"
                content = f"Routine operational summary for service node {i} in cluster alpha."
                mem_rows.append(
                    (
                        mid,
                        "episodic",
                        title,
                        content,
                        "explicit_fact",
                        0.75,
                        0,
                        1,
                        None,
                        f"src:{i}",
                        "{}",
                        1,
                        now,
                        now,
                    )
                )
                fts_rows.append((mid, title, content, "episodic"))
            conn.executemany(
                """
                INSERT INTO memories (
                    id, category, title, content, provenance, confidence,
                    pinned, valid, superseded_by, source_ref, metadata_json,
                    revision, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                mem_rows,
            )
            conn.executemany(
                "INSERT INTO memories_fts (memory_id, title, content, category) VALUES (?, ?, ?, ?)",
                fts_rows,
            )
            ent_rows = [
                (f"ent_scale_{i:03d}", "jira_issue", f"Service Ticket {i}", f"SCL-{i:04d}", "{}", now)
                for i in range(200)
            ]
            conn.executemany(
                """
                INSERT INTO entities (id, entity_type, canonical_name, external_key, metadata_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                ent_rows,
            )
            conn.execute(
                "INSERT INTO entity_links (id, src_entity_id, rel_type, dst_entity_id, source_ref, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                ("elnk_scale_1", "ent_scale_042", "relates_to", "ent_scale_043", "seed", now),
            )
            conn.execute(
                "INSERT INTO memory_entities (memory_id, entity_id, role) VALUES (?, ?, ?)",
                ("mem_scale_0999", "ent_scale_043", "subject"),
            )

        # Verify HybridRetriever.search enters db.transaction() exactly once.
        tx_count = 0
        real_tx = self.db.transaction

        def counting_tx():
            nonlocal tx_count
            tx_count += 1
            return real_tx()

        self.db.transaction = counting_tx  # type: ignore[method-assign]
        try:
            start = time.perf_counter()
            hits = self.retriever.search(
                "service node telemetry SCL-0042",
                entity_keys=["SCL-0042"],
                limit=10,
            )
            elapsed_ms = (time.perf_counter() - start) * 1000.0
        finally:
            self.db.transaction = real_tx  # type: ignore[method-assign]

        self.assertEqual(tx_count, 1)
        self.assertTrue(any(h.memory.id == "mem_scale_0999" and "entity_graph" in h.match_reasons for h in hits))
        self.assertLess(elapsed_ms, 200.0, f"Scaled search took {elapsed_ms:.1f} ms")


if __name__ == "__main__":
    unittest.main()
