from __future__ import annotations

from collections.abc import Sequence
from dataclasses import asdict, dataclass
from typing import Any

from jarvis.core.clock import Clock
from jarvis.core.text_utils import (
    detect_text_direction,
    extract_jira_keys,
    preserve_zwnj,
    to_persian_digits,
)
from jarvis.memory.retrieval import HybridRetriever
from jarvis.memory.store import MemoryStore
from jarvis.security.prompt_defense import PromptDefense

_DISCONNECTED_STATES = frozenset({"disconnected", "unsupported", "failed"})

_PI_CAPACITY_CUES = (
    "capacity",
    "overload",
    "allocated",
    "basket",
    "pi planner",
    "pi capacity",
    "ظرفیت",
    "اضافه‌بار",
    "اضافه بار",
    "سبد",
)


def _clean_text(value: Any, defense: PromptDefense | None) -> str:
    raw = str(value or "").strip()
    if not raw:
        return ""
    if defense is not None:
        return defense.sanitize_untrusted_text(raw)
    return preserve_zwnj(raw)


def collect_pi_planner_context(
    adapter_registry: Any,
    text: str,
    jira_keys: Sequence[str] | None = None,
    *,
    prompt_defense: PromptDefense | None = None,
) -> dict[str, Any] | None:
    """Gather sanitized read-only PI Planner facts when keys or capacity/PI terms appear."""
    if adapter_registry is None:
        return None
    pi_planner = getattr(adapter_registry, "pi_planner", None)
    if pi_planner is None:
        return None
    try:
        if pi_planner.status().state in _DISCONNECTED_STATES:
            return None
    except Exception:
        return None

    clean_q = preserve_zwnj(text or "").replace("ي", "ی").replace("ك", "ک")
    q_low = clean_q.casefold()
    keys = list(
        dict.fromkeys(
            k.strip().upper()
            for k in [*(jira_keys or ()), *extract_jira_keys(clean_q)]
            if str(k).strip()
        )
    )[:5]
    wants_capacity = any(cue in q_low for cue in _PI_CAPACITY_CUES)
    if not keys and not wants_capacity:
        return None

    defense = prompt_defense or PromptDefense()
    stories_out: list[dict[str, Any]] = []
    search_fn = getattr(pi_planner, "search_stories", None)

    for key in keys:
        matched_story: dict[str, Any] | None = None
        if callable(search_fn):
            try:
                hits = search_fn(key, limit=3)
            except Exception:
                hits = []
            for item in hits:
                if isinstance(item, dict) and str(item.get("key") or "").upper() == key:
                    matched_story = {
                        "key": key,
                        "summary": _clean_text(item.get("summary"), defense),
                        "team": _clean_text(item.get("team"), defense),
                        "basket": _clean_text(item.get("basket"), defense),
                        "status": _clean_text(item.get("status"), defense),
                        "dev_stage": _clean_text(item.get("dev_stage"), defense),
                        "dev_time": item.get("dev_time"),
                        "fetched_at_utc": item.get("fetched_at_utc"),
                        "fresh": bool(item.get("fresh", True)),
                    }
                    break

        deps_out: list[dict[str, Any]] = []
        try:
            raw_deps = pi_planner.get_story_dependencies(key)
        except Exception:
            raw_deps = []
        for dep in raw_deps[:10]:
            if not isinstance(dep, dict) or not dep.get("key"):
                continue
            deps_out.append(
                {
                    "key": _clean_text(dep.get("key"), defense),
                    "relation": _clean_text(dep.get("relation"), defense),
                    "direction": _clean_text(dep.get("direction"), defense),
                    "team": _clean_text(dep.get("team"), defense),
                    "summary": _clean_text(dep.get("summary"), defense),
                    "status": _clean_text(dep.get("status"), defense),
                    "fetched_at_utc": dep.get("fetched_at_utc"),
                    "fresh": bool(dep.get("fresh", True)),
                }
            )

        if matched_story is not None or deps_out:
            entry_fresh = (
                (matched_story["fresh"] if matched_story is not None else True)
                and all(d["fresh"] for d in deps_out)
            )
            entry_fetched = (
                matched_story.get("fetched_at_utc")
                if matched_story is not None
                else (deps_out[0].get("fetched_at_utc") if deps_out else None)
            )
            stories_out.append(
                {
                    "key": key,
                    "story": matched_story,
                    "dependencies": deps_out,
                    "fetched_at_utc": entry_fetched,
                    "fresh": entry_fresh,
                }
            )

    capacity_out: dict[str, Any] | None = None
    if wants_capacity:
        try:
            cap = pi_planner.get_pi_capacity()
        except Exception:
            cap = None
        if isinstance(cap, dict) and cap.get("supported", True) is not False:
            teams_clean: dict[str, dict[str, Any]] = {}
            for team_name, info in (cap.get("teams") or {}).items():
                if not isinstance(info, dict):
                    continue
                teams_clean[_clean_text(team_name, defense)] = {
                    "available": info.get("available"),
                    "committed": info.get("committed"),
                    "capacity_pct": info.get("capacity_pct"),
                    "story_count": info.get("story_count"),
                    "fresh": bool(info.get("fresh", cap.get("fresh", True))),
                }
            capacity_out = {
                "basket": _clean_text(cap.get("basket") or cap.get("pi_name"), defense),
                "teams": teams_clean,
                "fetched_at_utc": cap.get("fetched_at_utc"),
                "fresh": bool(cap.get("fresh", True)),
                "stale_reason": _clean_text(cap.get("stale_reason"), defense) or None,
            }

    if not stories_out and capacity_out is None:
        return None
    result: dict[str, Any] = {}
    if stories_out:
        result["stories"] = stories_out
    if capacity_out is not None:
        result["capacity"] = capacity_out
    return result

_COMMITMENT_CUES = (
    "promised",
    "promise",
    "commitment",
    "commitments",
    "deliver",
    "unresolved",
    "who promised",
    "تعهد",
    "قول",
    "تحویل",
    "چه کسی",
)

_WAITING_CUES = (
    "waiting",
    "still waiting",
    "unanswered",
    "awaiting",
    "منتظر",
    "بی‌پاسخ",
    "بی پاسخ",
)

_DECISION_CUES = (
    "decide",
    "decided",
    "decision",
    "postponed",
    "why was",
    "approving",
    "approved",
    "original email",
    "تصمیم",
    "چرا",
    "تعویق",
    "تأیید",
    "تایید",
    "تصویب",
    "ایمیل اصلی",
)


def _route_categories(question: str) -> tuple[list[str], str]:
    q = preserve_zwnj(question).replace("ي", "ی").replace("ك", "ک").casefold()
    if any(cue in q for cue in _WAITING_CUES):
        return ["commitment", "episodic"], "waiting"
    if any(cue in q for cue in _COMMITMENT_CUES):
        return ["commitment"], "commitment"
    if any(cue in q for cue in _DECISION_CUES):
        return ["decision", "episodic"], "decision"
    return ["decision", "commitment", "episodic", "semantic"], "general"


@dataclass
class KnowledgeAnswer:
    question: str
    answer_text: str
    citations: list[dict[str, Any]]
    confidence: float
    language: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class PersonalKnowledgeQA:
    """Answers personal knowledge queries with explicit memory ID and source_ref citations."""

    def __init__(
        self,
        memory_store: MemoryStore,
        retriever: HybridRetriever,
        clock: Clock,
        adapter_registry: Any = None,
    ) -> None:
        self.memory_store = memory_store
        self.retriever = retriever
        self.clock = clock
        self.adapter_registry = adapter_registry

    def answer(self, question: str, limit: int = 8) -> KnowledgeAnswer:
        clean_q = preserve_zwnj(question or "")
        lang = "fa" if detect_text_direction(clean_q) == "rtl" else "en"
        if not clean_q or limit <= 0:
            msg = (
                "سؤال مشخصی دریافت نشد."
                if lang == "fa"
                else "No question was provided."
            )
            return KnowledgeAnswer(
                question=clean_q,
                answer_text=msg,
                citations=[],
                confidence=0.0,
                language=lang,
            )

        categories, intent = _route_categories(clean_q)
        hits = self.retriever.search(
            clean_q,
            categories=categories,
            include_invalid=False,
            limit=limit,
        )
        if not hits and categories != ["decision", "commitment", "episodic", "semantic"]:
            hits = self.retriever.search(
                clean_q,
                categories=["decision", "commitment", "episodic", "semantic"],
                include_invalid=False,
                limit=limit,
            )

        records = [h.memory for h in hits]
        if not records and intent in {"waiting", "commitment"}:
            records = self.memory_store.list_memories(
                category="commitment", include_invalid=False, limit=limit
            )

        # Prefer unresolved commitments when asked about unresolved or waiting items.
        q_low = clean_q.casefold()
        if intent == "waiting" or any(w in q_low for w in ("unresolved", "open", "باز")):
            open_only = [
                r
                for r in records
                if r.category != "commitment"
                or str(r.metadata.get("status") or "open").lower() != "completed"
            ]
            if open_only:
                records = open_only

        pi_ctx = collect_pi_planner_context(self.adapter_registry, clean_q)
        if not records and not pi_ctx:
            msg = (
                "مورد مستندی در حافظه محلی پیدا نشد."
                if lang == "fa"
                else "No supporting records were found in local memory."
            )
            return KnowledgeAnswer(
                question=clean_q,
                answer_text=msg,
                citations=[],
                confidence=0.0,
                language=lang,
            )

        citations: list[dict[str, Any]] = []
        lines: list[str] = []
        next_idx = 1
        for rec in records[:limit]:
            supporting = rec.metadata.get("supporting_refs") or []
            source_ref = str(
                rec.source_ref or (supporting[0] if supporting else "") or rec.id
            )
            citations.append(
                {
                    "memory_id": rec.id,
                    "category": rec.category,
                    "title": rec.title,
                    "source_ref": source_ref,
                    "provenance": rec.provenance,
                    "confidence": rec.confidence,
                }
            )
            snippet = rec.content.replace("\n", " ").strip()
            if lang == "fa":
                idx_fa = to_persian_digits(str(next_idx), preserve_codes=False)
                lines.append(f"{idx_fa}. {snippet} [source: {source_ref}, id: {rec.id}]")
            else:
                lines.append(f"{next_idx}. {snippet} [source: {source_ref}, id: {rec.id}]")
            next_idx += 1

        pi_confidences: list[float] = []
        if pi_ctx:
            for entry in pi_ctx.get("stories") or []:
                key = str(entry.get("key") or "")
                story = entry.get("story")
                deps = entry.get("dependencies") or []
                is_fresh = bool(entry.get("fresh", True))
                conf = 0.85 if is_fresh else 0.72
                pi_confidences.append(conf)
                source_ref = f"pi_planner:story:{key}"
                citations.append(
                    {
                        "memory_id": source_ref,
                        "category": "pi_planner",
                        "title": (story or {}).get("summary") or key,
                        "source_ref": source_ref,
                        "provenance": "pi_planner_snapshot",
                        "confidence": conf,
                        "fetched_at_utc": entry.get("fetched_at_utc"),
                        "fresh": is_fresh,
                    }
                )
                dep_keys = [str(d.get("key")) for d in deps if d.get("key")]
                if lang == "fa":
                    stale_fa = " (داده قدیمی)" if not is_fresh else ""
                    summary_part = (
                        f" {story['summary']} ({story['status']})"
                        if story and story.get("summary")
                        else ""
                    )
                    dep_part = f" — وابستگی‌ها: {', '.join(dep_keys)}" if dep_keys else ""
                    idx_fa = to_persian_digits(str(next_idx), preserve_codes=False)
                    prose_fa = to_persian_digits(
                        f"{key}:{summary_part}{dep_part}{stale_fa}",
                        preserve_codes=True,
                    )
                    lines.append(f"{idx_fa}. {prose_fa} [source: {source_ref}]")
                else:
                    stale_en = " (stale data)" if not is_fresh else ""
                    summary_part = (
                        f" {story['summary']} ({story['status']})"
                        if story and story.get("summary")
                        else ""
                    )
                    dep_part = f" — dependencies: {', '.join(dep_keys)}" if dep_keys else ""
                    lines.append(
                        f"{next_idx}. {key}:{summary_part}{dep_part}{stale_en} [source: {source_ref}]"
                    )
                next_idx += 1

            cap = pi_ctx.get("capacity")
            if isinstance(cap, dict):
                basket = str(cap.get("basket") or "current")
                is_fresh = bool(cap.get("fresh", True))
                conf = 0.85 if is_fresh else 0.72
                pi_confidences.append(conf)
                source_ref = f"pi_planner:capacity:{basket}"
                citations.append(
                    {
                        "memory_id": source_ref,
                        "category": "pi_planner",
                        "title": f"PI Planner capacity ({basket})",
                        "source_ref": source_ref,
                        "provenance": "pi_planner_snapshot",
                        "confidence": conf,
                        "fetched_at_utc": cap.get("fetched_at_utc"),
                        "fresh": is_fresh,
                    }
                )
                team_parts = [
                    f"{t} {info.get('capacity_pct')}%"
                    for t, info in (cap.get("teams") or {}).items()
                    if info.get("capacity_pct") is not None
                ]
                if lang == "fa":
                    stale_fa = " (داده قدیمی)" if not is_fresh else ""
                    idx_fa = to_persian_digits(str(next_idx), preserve_codes=False)
                    prose_fa = to_persian_digits(
                        f"ظرفیت PI Planner ({basket}): {'، '.join(team_parts)}{stale_fa}",
                        preserve_codes=True,
                    )
                    lines.append(f"{idx_fa}. {prose_fa} [source: {source_ref}]")
                else:
                    stale_en = " (stale data)" if not is_fresh else ""
                    lines.append(
                        f"{next_idx}. PI Planner capacity ({basket}): {', '.join(team_parts)}{stale_en} [source: {source_ref}]"
                    )

        header = (
            "موارد مرتبط از حافظه محلی:"
            if (lang == "fa" and records)
            else (
                "اطلاعات مرتبط از PI Planner:"
                if lang == "fa"
                else (
                    "Relevant records from local memory:"
                    if records
                    else "Relevant read-only facts from PI Planner:"
                )
            )
        )
        answer_text = "\n".join([header, *lines])
        all_confs = [r.confidence for r in records[:limit]] + pi_confidences
        avg_conf = sum(all_confs) / len(all_confs)
        return KnowledgeAnswer(
            question=clean_q,
            answer_text=answer_text,
            citations=citations,
            confidence=round(avg_conf, 2),
            language=lang,
        )
