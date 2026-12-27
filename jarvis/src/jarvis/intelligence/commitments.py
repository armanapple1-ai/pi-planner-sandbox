from __future__ import annotations

from dataclasses import asdict, dataclass
import re
from typing import Any

from jarvis.core.clock import Clock
from jarvis.core.errors import JarvisError
from jarvis.core.text_utils import (
    extract_jira_keys,
    normalize_persian_digits,
    preserve_zwnj,
)
from jarvis.memory.models import MemoryRecord
from jarvis.memory.store import MemoryStore
from jarvis.scheduling.nl_parser import NaturalLanguageScheduler

_SENTENCE_SPLIT_RE = re.compile(r"(?:[\n\r]+|(?<=[.!?؟;])\s+)")

_EN_ACTION_VERBS = (
    r"(?:send(?:\s+over)?|provide|deliver|resolve|share|prepare|submit|finish|"
    r"complete|investigate|review|update|fix|handle|follow\s+up|get\s+back|"
    r"answer|reply|produce|draft|schedule|check|confirm|address|ship)"
)

_EN_DEADLINE_RE = re.compile(
    r"\b("
    r"(?:by|before|until|on)\s+(?:the\s+)?(?:end\s+of\s+(?:the\s+)?sprint|"
    r"next\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)|"
    r"(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(?:\s+(?:at\s+)?\d{1,2}(?::\d{2})?(?:\s*(?:am|pm))?(?:\s+\w+\s+time)?)?|"
    r"\d{4}[/-]\d{1,2}[/-]\d{1,2}(?:\s+(?:at\s+)?\d{1,2}(?::\d{2})?(?:\s*(?:am|pm))?)?|"
    r"tomorrow(?:\s+(?:morning|afternoon|evening|at\s+\d{1,2}(?::\d{2})?(?:\s*(?:am|pm))?))?|"
    r"today|eod|end\s+of\s+day)"
    r"|tomorrow(?:\s+(?:morning|afternoon|evening|at\s+\d{1,2}(?::\d{2})?(?:\s*(?:am|pm))?))?"
    r"|in\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:working|business)\s+days?"
    r"|today"
    r")\b",
    re.IGNORECASE,
)

_FA_DEADLINE_RE = re.compile(
    r"(?:"
    r"(?:تا|پیش\s+از|قبل\s+از)\s+(?:تاریخ\s+)?(?:"
    r"ساعت\s*[\d۰-۹]{1,2}(?::[\d۰-۹]{2})?(?:\s+روز\s+[\d۰-۹]{4}[/-][\d۰-۹]{1,2}[/-][\d۰-۹]{1,2})?"
    r"|[\d۰-۹]{4}[/-][\d۰-۹]{1,2}[/-][\d۰-۹]{1,2}(?:\s*(?:ساعت)?\s*[\d۰-۹]{1,2}(?::[\d۰-۹]{2})?)?"
    r"|پایان\s+اسپرینت"
    r"|چهار[\s\u200c]*شنبه|پنج[\s\u200c]*شنبه|سه[\s\u200c]*شنبه|یک[\s\u200c]*شنبه|دو[\s\u200c]*شنبه|شنبه|جمعه"
    r"|فردا|امروز"
    r")"
    r"|فردا|امروز"
    r")"
)

_EN_FIRST_PERSON_RE = re.compile(
    rf"\b(?P<pronoun>I|We)\s+(?:will|'ll|promise\s+to|commit\s+to)\s+(?P<rest>{_EN_ACTION_VERBS}\b.+)",
    re.IGNORECASE,
)

_EN_THIRD_PERSON_RE = re.compile(
    rf"^(?P<person>[A-Z][A-Za-z0-9_.'\-]*(?:\s+[A-Z][A-Za-z0-9_.'\-]*)?)\s+"
    rf"(?:will|'ll)\s+(?P<rest>{_EN_ACTION_VERBS}\b.+)",
)

_EN_REQUEST_RE = re.compile(
    rf"\b(?:please|kindly|could\s+you(?:\s+please)?|can\s+you(?:\s+please)?)\s+(?P<rest>{_EN_ACTION_VERBS}\b.+)",
    re.IGNORECASE,
)

_FA_FIRST_SINGULAR_RE = re.compile(
    r"(?:ارسال\s*می[\s\u200c]*کنم|ارائه\s*می[\s\u200c]*کنم|تحویل\s*می[\s\u200c]*دهم|"
    r"انجام\s*می[\s\u200c]*دهم|آماده\s*می[\s\u200c]*کنم|بررسی\s*می[\s\u200c]*کنم|"
    r"پیگیری\s*می[\s\u200c]*کنم|پاسخ\s*می[\s\u200c]*دهم|تکمیل\s*می[\s\u200c]*کنم|"
    r"می[\s\u200c]*فرستم|می[\s\u200c]*دهم|خواهم\s+فرستاد|ارسال\s+خواهم\s+کرد|"
    r"تحویل\s+خواهم\s+داد|ارائه\s+خواهم\s+داد|انجام\s+خواهم\s+داد|بررسی\s+خواهم\s+کرد)"
)

_FA_FIRST_PLURAL_RE = re.compile(
    r"(?:ارسال\s*می[\s\u200c]*کنیم|ارائه\s*می[\s\u200c]*کنیم|تحویل\s*می[\s\u200c]*دهیم|"
    r"انجام\s*می[\s\u200c]*دهیم|آماده\s*می[\s\u200c]*کنیم|بررسی\s*می[\s\u200c]*کنیم|"
    r"پیگیری\s*می[\s\u200c]*کنیم|پاسخ\s*می[\s\u200c]*دهیم|تکمیل\s*می[\s\u200c]*دهیم|"
    r"می[\s\u200c]*فرستیم|می[\s\u200c]*دهیم|خواهیم\s+فرستاد|ارسال\s+خواهیم\s+کرد|"
    r"تحویل\s+خواهیم\s+داد|حل\s+می[\s\u200c]*کنیم)"
)

_FA_THIRD_PERSON_RE = re.compile(
    r"(?:ارسال\s*می[\s\u200c]*کند|ارائه\s*می[\s\u200c]*کند|تحویل\s*می[\s\u200c]*دهد|"
    r"انجام\s*می[\s\u200c]*دهد|آماده\s*می[\s\u200c]*کند|آماده\s*می[\s\u200c]*شود|"
    r"ارسال\s+خواهد\s+شد|تحویل\s+داده\s*می[\s\u200c]*شود|بررسی\s*می[\s\u200c]*کند|"
    r"پیگیری\s*می[\s\u200c]*کند|پاسخ\s*می[\s\u200c]*دهد|تکمیل\s*می[\s\u200c]*کند|"
    r"می[\s\u200c]*فرستد|می[\s\u200c]*دهد|خواهد\s+فرستاد|ارسال\s+خواهد\s+کرد|"
    r"تحویل\s+خواهد\s+داد)"
)

_FA_REQUEST_RE = re.compile(
    r"لطفاً\s+(?P<rest>.+?(?:پاسخ\s+دهید|ارسال\s+کنید|بررسی\s+کنید|مرور\s+کنید|"
    r"تأیید\s+کنید|تایید\s+کنید|پیگیری\s+کنید|تحویل\s+دهید|ارائه\s+دهید|اعلام\s+کنید))"
)

_FA_NON_NAME_PREFIXES = frozenset(
    {
        "سلام",
        "با",
        "در",
        "این",
        "آن",
        "لطفاً",
        "لطفا",
        "اگر",
        "پس",
        "گزارش",
        "بازبینی",
        "بررسی",
        "تیم",
        "ظرفیت",
        "دوستان",
        "پیشنهاد",
        "وضعیت",
        "نتیجه",
        "پیرو",
        "برای",
        "همه",
        "ما",
        "من",
    }
)

_EN_NON_NAME_SUBJECTS = frozenset(
    {
        "this",
        "that",
        "it",
        "they",
        "there",
        "here",
        "please",
        "tomorrow",
        "today",
        "friday",
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "saturday",
        "sunday",
    }
)

_FA_TRAILING_VERB_RE = re.compile(
    r"\s+(?:تا|پیش\s+از|قبل\s+از)\s+.+$"
)


def _normalize_fa_letters(text: str) -> str:
    return text.replace("ي", "ی").replace("ك", "ک")


def _clean_email_token(value: str) -> str:
    return (value or "").strip().lower()


def _sender_display(email: dict[str, Any], fallback: str) -> str:
    name = preserve_zwnj(str(email.get("sender_name") or "")).strip()
    if name:
        return name
    sender = str(email.get("sender") or "").strip()
    if sender:
        return sender
    return fallback


def _first_recipient(email: dict[str, Any]) -> str:
    recipients = email.get("to") or []
    if isinstance(recipients, str):
        return recipients.strip() or "recipient"
    for item in recipients:
        text = str(item or "").strip()
        if text:
            return text
    return "recipient"


def _person_matches_user(person: str, user_email: str) -> bool:
    p = person.strip().lower()
    u = user_email.strip().lower()
    if not p or not u:
        return False
    if p == u:
        return True
    local = u.split("@", 1)[0]
    local_parts = [part for part in re.split(r"[._\-]+", local) if part]
    if p == local:
        return True
    return p in {"me", "i", "myself"} or (bool(local_parts) and p == local_parts[0])


def _split_sentences(text: str) -> list[str]:
    cleaned = preserve_zwnj(text or "")
    if not cleaned:
        return []
    parts = [seg.strip(" .;\t") for seg in _SENTENCE_SPLIT_RE.split(cleaned)]
    return [p for p in parts if len(p) >= 6]


def _normalize_deadline_for_parser(deadline_text: str) -> str:
    text = normalize_persian_digits(_normalize_fa_letters(deadline_text)).strip()
    text = re.sub(r"\s+(?:tehran|utc|local)\s+time\b", "", text, flags=re.IGNORECASE)
    text = re.sub(r"^before\s+", "by ", text, flags=re.IGNORECASE)
    text = re.sub(r"^پیش\s+از\s+", "تا ", text)
    text = re.sub(r"^قبل\s+از\s+", "تا ", text)
    text = re.sub(r"^تا\s+تاریخ\s+", "", text)
    text = re.sub(
        r"\b((?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun|monday|tuesday|wednesday|thursday|friday|saturday|sunday))\s+(\d{1,2}:\d{2})\b",
        r"\1 at \2",
        text,
        flags=re.IGNORECASE,
    )
    # Reorder "ساعت 15 روز 1405/10/04" -> "1405/10/04 ساعت 15"
    m_fa_order = re.match(r"^(?:تا\s+)?ساعت\s*(\d{1,2}(?::\d{2})?)\s+روز\s+(\d{4}[/-]\d{1,2}[/-]\d{1,2})$", text)
    if m_fa_order:
        return f"{m_fa_order.group(2)} ساعت {m_fa_order.group(1)}"
    return text


def _strip_deadline_en(text: str, deadline_text: str) -> str:
    if deadline_text:
        idx = text.lower().find(deadline_text.lower())
        if idx >= 0:
            candidate = (text[:idx] + " " + text[idx + len(deadline_text) :]).strip(" ,.-")
            candidate = re.sub(r"\s+", " ", candidate).strip()
            if candidate:
                return candidate
    return re.sub(r"\s+", " ", text).strip(" ,.-")


def _strip_fa_deliverable(sentence: str, person_prefix: str = "") -> str:
    text = preserve_zwnj(sentence)
    if person_prefix and text.startswith(person_prefix):
        text = text[len(person_prefix) :].strip()
    if " را " in text:
        text = text.split(" را ", 1)[0].strip()
    else:
        text = _FA_TRAILING_VERB_RE.sub("", text).strip()
        text = _FA_FIRST_SINGULAR_RE.sub("", text)
        text = _FA_FIRST_PLURAL_RE.sub("", text)
        text = _FA_THIRD_PERSON_RE.sub("", text)
    text = text.strip(" ،.,:;!؟")
    return text or preserve_zwnj(sentence)


@dataclass
class DetectedCommitment:
    responsible_person: str
    deliverable: str
    deadline_text: str
    deadline_utc: str
    direction: str
    source_ref: str
    confidence: float
    evidence_snippet: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class CommitmentDetector:
    """Detects EN/FA commitments from emails and manages evidence-backed completion."""

    def __init__(
        self,
        memory_store: MemoryStore,
        nl_scheduler: NaturalLanguageScheduler,
        clock: Clock,
    ) -> None:
        self.memory_store = memory_store
        self.nl_scheduler = nl_scheduler
        self.clock = clock

    def _resolve_deadline(self, text: str, is_fa: bool) -> tuple[str, str]:
        match = _FA_DEADLINE_RE.search(text) if is_fa else _EN_DEADLINE_RE.search(text)
        if not match:
            return "", ""
        deadline_text = preserve_zwnj(match.group(0)).strip(" ,.،")
        parser_input = _normalize_deadline_for_parser(deadline_text)
        parsed = self.nl_scheduler.parse(parser_input)
        if parsed.trigger_at_utc is not None and not parsed.ambiguous:
            return deadline_text, parsed.trigger_at_utc.isoformat()
        return deadline_text, ""

    def detect_from_email(
        self,
        email: dict[str, Any],
        user_email: str = "me@corp.invalid",
    ) -> list[DetectedCommitment]:
        body = str(email.get("body_text") or email.get("body") or "")
        source_ref = str(
            email.get("message_id")
            or email.get("id")
            or email.get("source_ref")
            or ""
        )
        sender = str(email.get("sender") or "")
        is_from_me = _clean_email_token(sender) == _clean_email_token(user_email)
        sender_label = _sender_display(email, user_email if is_from_me else "sender")

        results: list[DetectedCommitment] = []
        seen_snippets: set[str] = set()

        for sentence in _split_sentences(body):
            snippet = preserve_zwnj(sentence)
            if snippet in seen_snippets:
                continue

            detected = self._detect_english_sentence(
                snippet, source_ref, is_from_me, sender_label, user_email, email
            )
            if detected is None:
                detected = self._detect_persian_sentence(
                    snippet, source_ref, is_from_me, sender_label, user_email, email
                )
            if detected is not None:
                seen_snippets.add(snippet)
                results.append(detected)

        return results

    def _detect_english_sentence(
        self,
        sentence: str,
        source_ref: str,
        is_from_me: bool,
        sender_label: str,
        user_email: str,
        email: dict[str, Any],
    ) -> DetectedCommitment | None:
        m_fp = _EN_FIRST_PERSON_RE.search(sentence)
        if m_fp:
            pronoun = m_fp.group("pronoun").lower()
            rest = m_fp.group("rest").strip()
            deadline_text, deadline_utc = self._resolve_deadline(rest, is_fa=False)
            deliverable = _strip_deadline_en(rest, deadline_text)
            direction = "by_me" if is_from_me else "to_me"
            if is_from_me:
                responsible = sender_label if pronoun == "i" else f"{sender_label} (team)"
            else:
                responsible = sender_label if pronoun == "i" else f"{sender_label} (team)"
            return DetectedCommitment(
                responsible_person=responsible,
                deliverable=deliverable,
                deadline_text=deadline_text,
                deadline_utc=deadline_utc,
                direction=direction,
                source_ref=source_ref,
                confidence=0.9 if deadline_utc else 0.82,
                evidence_snippet=sentence,
            )

        m_req = _EN_REQUEST_RE.search(sentence)
        if m_req:
            rest = m_req.group("rest").strip()
            deadline_text, deadline_utc = self._resolve_deadline(rest, is_fa=False)
            deliverable = _strip_deadline_en(rest, deadline_text)
            if is_from_me:
                direction = "to_me"
                responsible = _first_recipient(email)
            else:
                direction = "by_me"
                responsible = user_email
            return DetectedCommitment(
                responsible_person=responsible,
                deliverable=deliverable,
                deadline_text=deadline_text,
                deadline_utc=deadline_utc,
                direction=direction,
                source_ref=source_ref,
                confidence=0.78 if deadline_utc else 0.72,
                evidence_snippet=sentence,
            )

        m_tp = _EN_THIRD_PERSON_RE.match(sentence)
        if m_tp:
            person = m_tp.group("person").strip()
            if person.lower() not in _EN_NON_NAME_SUBJECTS:
                rest = m_tp.group("rest").strip()
                deadline_text, deadline_utc = self._resolve_deadline(rest, is_fa=False)
                deliverable = _strip_deadline_en(rest, deadline_text)
                direction = "by_me" if _person_matches_user(person, user_email) else "to_me"
                return DetectedCommitment(
                    responsible_person=person,
                    deliverable=deliverable,
                    deadline_text=deadline_text,
                    deadline_utc=deadline_utc,
                    direction=direction,
                    source_ref=source_ref,
                    confidence=0.86 if deadline_utc else 0.78,
                    evidence_snippet=sentence,
                )

        return None

    def _detect_persian_sentence(
        self,
        sentence: str,
        source_ref: str,
        is_from_me: bool,
        sender_label: str,
        user_email: str,
        email: dict[str, Any],
    ) -> DetectedCommitment | None:
        norm = _normalize_fa_letters(sentence)
        if _FA_FIRST_SINGULAR_RE.search(norm) or _FA_FIRST_PLURAL_RE.search(norm):
            deadline_text, deadline_utc = self._resolve_deadline(sentence, is_fa=True)
            deliverable = _strip_fa_deliverable(sentence)
            direction = "by_me" if is_from_me else "to_me"
            return DetectedCommitment(
                responsible_person=sender_label,
                deliverable=deliverable,
                deadline_text=deadline_text,
                deadline_utc=deadline_utc,
                direction=direction,
                source_ref=source_ref,
                confidence=0.88 if deadline_utc else 0.8,
                evidence_snippet=sentence,
            )

        m_req = _FA_REQUEST_RE.search(norm)
        if m_req:
            deadline_text, deadline_utc = self._resolve_deadline(sentence, is_fa=True)
            deliverable = _strip_fa_deliverable(preserve_zwnj(m_req.group("rest")))
            if is_from_me:
                direction = "to_me"
                responsible = _first_recipient(email)
            else:
                direction = "by_me"
                responsible = user_email
            return DetectedCommitment(
                responsible_person=responsible,
                deliverable=deliverable,
                deadline_text=deadline_text,
                deadline_utc=deadline_utc,
                direction=direction,
                source_ref=source_ref,
                confidence=0.76 if deadline_utc else 0.7,
                evidence_snippet=sentence,
            )

        if _FA_THIRD_PERSON_RE.search(norm):
            deadline_text, deadline_utc = self._resolve_deadline(sentence, is_fa=True)
            first_token = sentence.split(" ", 1)[0].strip(" ،,.:")
            if (
                first_token
                and first_token not in _FA_NON_NAME_PREFIXES
                and re.fullmatch(r"[\u0600-\u06FF\u200c]{2,24}", first_token)
            ):
                responsible = first_token
                deliverable = _strip_fa_deliverable(sentence, person_prefix=first_token)
            else:
                responsible = sender_label
                deliverable = _strip_fa_deliverable(sentence)
            direction = "by_me" if _person_matches_user(responsible, user_email) else "to_me"
            return DetectedCommitment(
                responsible_person=responsible,
                deliverable=deliverable,
                deadline_text=deadline_text,
                deadline_utc=deadline_utc,
                direction=direction,
                source_ref=source_ref,
                confidence=0.84 if deadline_utc else 0.76,
                evidence_snippet=sentence,
            )

        return None

    def record_commitments(
        self,
        email: dict[str, Any],
        user_email: str = "me@corp.invalid",
    ) -> list[MemoryRecord]:
        detected = self.detect_from_email(email, user_email=user_email)
        email_keys = [str(k).strip() for k in (email.get("jira_keys") or []) if str(k).strip()]
        records: list[MemoryRecord] = []
        for item in detected:
            keys = list(dict.fromkeys([*extract_jira_keys(item.evidence_snippet), *email_keys]))
            entities: list[tuple[str, str, str | None]] = [
                ("jira_issue", key, key) for key in keys
            ]
            rec = self.memory_store.add_commitment(
                responsible_person=item.responsible_person,
                deliverable=item.deliverable,
                deadline_utc=item.deadline_utc,
                source_ref=item.source_ref,
                direction=item.direction,
                status="open",
                evidence_of_completion=None,
                confidence=item.confidence,
                entities=entities or None,
            )
            records.append(rec)
        return records

    def mark_completed(self, memory_id: str, completion_evidence: str) -> MemoryRecord:
        evidence = preserve_zwnj(str(completion_evidence or "")).strip()
        if not evidence:
            raise JarvisError(
                component="intelligence.commitments",
                code="EVIDENCE_REQUIRED",
                technical_message=(
                    f"Refused to mark commitment {memory_id!r} completed without supporting evidence."
                ),
                user_message="A commitment cannot be marked completed without supporting evidence.",
                likely_causes=["Empty or whitespace-only completion_evidence was provided."],
                suggested_actions=["Provide an email ID, Jira key, or confirmation note proving completion."],
            )
        record = self.memory_store.get_memory(memory_id)
        if record is None:
            raise JarvisError(
                component="intelligence.commitments",
                code="MEMORY_NOT_FOUND",
                technical_message=f"Commitment memory not found: {memory_id}",
                user_message="The requested commitment record could not be found.",
            )
        if record.category != "commitment":
            raise JarvisError(
                component="intelligence.commitments",
                code="INVALID_MEMORY_CATEGORY",
                technical_message=(
                    f"Memory {memory_id!r} has category {record.category!r}, expected 'commitment'."
                ),
                user_message="Only commitment records can be marked completed.",
            )

        updated_meta = dict(record.metadata)
        updated_meta["status"] = "completed"
        updated_meta["evidence_of_completion"] = evidence
        updated_meta["completed_at_utc"] = self.clock.iso_utc()
        updated_content = (
            f"{updated_meta.get('responsible_person', '')}: "
            f"{updated_meta.get('deliverable', record.title)} "
            f"(deadline: {updated_meta.get('deadline_utc', '')}, "
            f"status: completed, direction: {updated_meta.get('direction', '')}, "
            f"evidence: {evidence})"
        )
        return self.memory_store.update_memory(
            memory_id,
            content=updated_content,
            metadata=updated_meta,
            expected_revision=record.revision,
        )
