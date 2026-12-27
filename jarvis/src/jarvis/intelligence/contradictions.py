from __future__ import annotations

from collections.abc import Iterable
from dataclasses import asdict, dataclass
import re
from typing import Any

from jarvis.core.clock import Clock
from jarvis.core.text_utils import (
    extract_jira_keys,
    normalize_persian_digits,
    preserve_zwnj,
)
from jarvis.memory.retrieval import HybridRetriever
from jarvis.memory.store import MemoryStore

_TOKEN_RE = re.compile(r"[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*|[\u0600-\u06FF\u200c]+")

_STOP_WORDS = frozenset(
    {
        "the",
        "and",
        "for",
        "with",
        "that",
        "this",
        "from",
        "now",
        "are",
        "was",
        "were",
        "will",
        "have",
        "has",
        "into",
        "our",
        "your",
        "sprint",
        "change",
        "changes",
        "decision",
        "email",
        "please",
        "note",
        "در",
        "از",
        "به",
        "با",
        "برای",
        "این",
        "آن",
        "را",
        "که",
        "است",
        "شد",
        "شود",
        "و",
    }
)

_RESTRICT_TERMS = frozenset(
    {
        "freeze",
        "frozen",
        "postpone",
        "postponed",
        "defer",
        "deferred",
        "delay",
        "delayed",
        "exclude",
        "excluded",
        "keep",
        "kept",
        "retain",
        "preserve",
        "hold",
        "pause",
        "paused",
        "disable",
        "disabled",
        "ban",
        "stop",
        "lock",
        "locked",
        "فریز",
        "توقف",
        "متوقف",
        "تعویق",
        "مخالفت",
        "حذف",
        "غیرفعال",
        "ممنوع",
        "حفظ",
        "نگهداری",
    }
)

_CHANGE_ENABLE_TERMS = frozenset(
    {
        "re-enable",
        "reenable",
        "enable",
        "enabled",
        "include",
        "included",
        "cancel",
        "cancelled",
        "canceled",
        "revert",
        "reverted",
        "reverse",
        "reversing",
        "change",
        "changed",
        "modify",
        "modified",
        "override",
        "overriding",
        "resume",
        "unfreeze",
        "replace",
        "replacing",
        "remove",
        "drop",
        "لغو",
        "تغییر",
        "بازنگری",
        "برگرداندن",
        "جایگزین",
        "بازگشت",
        "فعال",
        "اضافه",
        "اصلاح",
        "نقض",
    }
)

_APPROVE_TERMS = frozenset(
    {
        "approve",
        "approved",
        "confirm",
        "confirmed",
        "adopt",
        "adopted",
        "accept",
        "accepted",
        "use",
        "using",
        "keep",
        "تأیید",
        "تایید",
        "تصویب",
        "ثبت",
        "موافقت",
    }
)

_OPPOSE_CANCEL_TERMS = frozenset(
    {
        "cancel",
        "cancelled",
        "canceled",
        "reject",
        "rejected",
        "revert",
        "reverted",
        "reverse",
        "reversing",
        "override",
        "overriding",
        "disable",
        "disabled",
        "remove",
        "drop",
        "exclude",
        "excluded",
        "change",
        "modify",
        "replace",
        "instead",
        "لغو",
        "رد",
        "مخالفت",
        "حذف",
        "تغییر",
        "غیرفعال",
    }
)

_OPPOSITION_PAIRS: tuple[tuple[str, frozenset[str], str, frozenset[str]], ...] = (
    ("restrict/freeze", _RESTRICT_TERMS, "enable/modify/override", _CHANGE_ENABLE_TERMS),
    ("approve/adopt", _APPROVE_TERMS, "cancel/oppose/change", _OPPOSE_CANCEL_TERMS),
)

_EXPLICIT_CONFLICT_CUES = (
    "conflict",
    "reversing",
    "override",
    "contradict",
    "revert",
    "لغو",
    "مخالفت",
    "نقض",
    "تغییر",
)


def _norm_tokens(text: str) -> set[str]:
    normalized = normalize_persian_digits(text.replace("ي", "ی").replace("ك", "ک")).casefold()
    return {tok.strip("-") for tok in _TOKEN_RE.findall(normalized) if len(tok.strip("-")) >= 2}


def _topic_tokens(tokens: set[str]) -> set[str]:
    polarity = _RESTRICT_TERMS | _CHANGE_ENABLE_TERMS | _APPROVE_TERMS | _OPPOSE_CANCEL_TERMS
    return {t for t in tokens if t not in _STOP_WORDS and t not in polarity}


def _detect_conflict_labels(
    prior_tokens: set[str], new_tokens: set[str]
) -> tuple[str, str, set[str], set[str]] | None:
    for left_label, left_set, right_label, right_set in _OPPOSITION_PAIRS:
        p_left = prior_tokens & left_set
        n_right = new_tokens & right_set
        if p_left and n_right and not (prior_tokens & right_set and not p_left):
            # Ensure the new statement does not merely repeat the exact same prior term without opposing intent.
            if n_right - prior_tokens:
                return left_label, right_label, p_left, n_right
        p_right = prior_tokens & right_set
        n_left = new_tokens & left_set
        if p_right and n_left and not (prior_tokens & left_set and not p_right):
            if n_left - prior_tokens:
                return right_label, left_label, p_right, n_left
    return None


@dataclass
class ContradictionFinding:
    new_statement: str
    new_source_ref: str
    conflicting_decision_id: str
    conflicting_decision_text: str
    conflicting_source_ref: str
    explanation: str
    shared_entities: list[str]
    confidence: float

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class ContradictionDetector:
    """Detects statements contradicting valid prior decisions and cites both sources."""

    def __init__(
        self,
        memory_store: MemoryStore,
        retriever: HybridRetriever,
        clock: Clock,
    ) -> None:
        self.memory_store = memory_store
        self.retriever = retriever
        self.clock = clock

    def check_against_decisions(
        self,
        statement: str,
        source_ref: str,
        entity_keys: Iterable[str] = (),
    ) -> list[ContradictionFinding]:
        clean_statement = preserve_zwnj(statement or "")
        if not clean_statement:
            return []

        explicit_keys = [str(k).strip() for k in entity_keys if str(k).strip()]
        statement_keys = extract_jira_keys(clean_statement)
        all_keys = list(dict.fromkeys([*explicit_keys, *statement_keys]))

        hits = self.retriever.search(
            clean_statement,
            categories=["decision"],
            entity_keys=all_keys or None,
            include_invalid=False,
            limit=25,
        )

        # Also inspect recent valid decisions in case phrasing had low BM25 overlap.
        seen_ids = {h.memory.id for h in hits}
        extra_decisions = self.memory_store.list_memories(
            category="decision", include_invalid=False, limit=50
        )

        candidates: list[tuple[Any, list[str]]] = [
            (h.memory, list(h.matched_entities)) for h in hits
        ]
        for mem in extra_decisions:
            if mem.id not in seen_ids:
                candidates.append((mem, []))

        new_tokens = _norm_tokens(clean_statement)
        new_topic = _topic_tokens(new_tokens)
        has_explicit_cue = any(cue in clean_statement.casefold() for cue in _EXPLICIT_CONFLICT_CUES)

        findings: list[ContradictionFinding] = []
        for decision, matched_entities in candidates:
            decision_text = preserve_zwnj(
                str(decision.metadata.get("decision_text") or decision.content or "")
            )
            supporting_refs = decision.metadata.get("supporting_refs") or []
            decision_source_ref = str(
                decision.source_ref
                or (supporting_refs[0] if supporting_refs else "")
                or decision.id
            )
            if decision_source_ref == source_ref and decision_text == clean_statement:
                continue

            prior_tokens = _norm_tokens(f"{decision.title} {decision_text}")
            prior_topic = _topic_tokens(prior_tokens)
            shared_topic = sorted(prior_topic & new_topic)
            dec_keys = set(extract_jira_keys(decision_text)) | {
                str(p).strip() for p in (decision.metadata.get("related_projects") or []) if str(p).strip()
            }
            shared_entity_set: list[str] = []
            for label in [*matched_entities, *(k for k in all_keys if k in dec_keys)]:
                if label and label not in shared_entity_set:
                    shared_entity_set.append(label)

            union_topic = prior_topic | new_topic
            jaccard = (len(shared_topic) / len(union_topic)) if union_topic else 0.0
            if not shared_entity_set and len(shared_topic) < 2 and jaccard < 0.2:
                continue

            conflict = _detect_conflict_labels(prior_tokens, new_tokens)
            if conflict is None:
                continue
            prior_label, new_label, prior_terms, new_terms = conflict

            shared_entities = list(dict.fromkeys([*shared_entity_set, *shared_topic]))
            confidence = min(
                0.98,
                round(
                    0.55
                    + 0.12 * min(2, len(shared_entity_set))
                    + 0.06 * min(3, len(shared_topic))
                    + (0.1 if has_explicit_cue else 0.0),
                    2,
                ),
            )
            prior_kw = ", ".join(sorted(prior_terms)[:3])
            new_kw = ", ".join(sorted(new_terms)[:3])
            subject_str = ", ".join(shared_entities[:4])
            explanation = (
                f"Conflict detected on [{subject_str}]: prior decision from "
                f"'{decision_source_ref}' ({prior_label}: {prior_kw}) conflicts with "
                f"new statement from '{source_ref}' ({new_label}: {new_kw})."
            )
            findings.append(
                ContradictionFinding(
                    new_statement=clean_statement,
                    new_source_ref=source_ref,
                    conflicting_decision_id=decision.id,
                    conflicting_decision_text=decision_text,
                    conflicting_source_ref=decision_source_ref,
                    explanation=explanation,
                    shared_entities=shared_entities,
                    confidence=confidence,
                )
            )

        findings.sort(key=lambda f: f.confidence, reverse=True)
        return findings
