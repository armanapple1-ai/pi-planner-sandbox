from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, timezone
import re
from typing import Any

from jarvis.core.calendar_utils import BusinessCalendar
from jarvis.core.clock import Clock
from jarvis.core.text_utils import (
    detect_text_direction,
    extract_jira_keys,
    normalize_persian_digits,
)

_CLOSED_STATUSES = ["Done", "Closed", "Resolved"]

_EN_NUMBERS: dict[str, int] = {
    "a": 1,
    "an": 1,
    "one": 1,
    "two": 2,
    "three": 3,
    "four": 4,
    "five": 5,
    "six": 6,
    "seven": 7,
    "eight": 8,
    "nine": 9,
    "ten": 10,
    "eleven": 11,
    "twelve": 12,
}

_FA_NUMBERS: dict[str, int] = {
    "یک": 1,
    "یه": 1,
    "دو": 2,
    "سه": 3,
    "چهار": 4,
    "پنج": 5,
    "شش": 6,
    "شیش": 6,
    "هفت": 7,
    "هشت": 8,
    "نه": 9,
    "ده": 10,
    "یازده": 11,
    "دوازده": 12,
}

# Python weekday(): Mon=0 .. Sun=6
_EN_FULL_WEEKDAYS: dict[str, int] = {
    "monday": 0,
    "tuesday": 1,
    "wednesday": 2,
    "thursday": 3,
    "friday": 4,
    "saturday": 5,
    "sunday": 6,
}

_EN_SHORT_WEEKDAYS: dict[str, int] = {
    "mon": 0,
    "tue": 1,
    "tues": 1,
    "wed": 2,
    "thu": 3,
    "thur": 3,
    "thurs": 3,
    "fri": 4,
    "sat": 5,
    "sun": 6,
}

_EN_WEEKDAYS: dict[str, int] = {**_EN_FULL_WEEKDAYS, **_EN_SHORT_WEEKDAYS}

# Ordered longest-first so compound names match before "شنبه".
_FA_WEEKDAY_PATTERNS: tuple[tuple[str, int], ...] = (
    (r"چهار[\s\u200c]*شنبه", 2),
    (r"پنج[\s\u200c]*شنبه", 3),
    (r"سه[\s\u200c]*شنبه", 1),
    (r"یک[\s\u200c]*شنبه", 6),
    (r"دو[\s\u200c]*شنبه", 0),
    (r"شنبه", 5),
    (r"جمعه", 4),
)

_EN_NUM_ALT = "|".join(sorted(_EN_NUMBERS.keys(), key=len, reverse=True))
_FA_NUM_ALT = "|".join(sorted(_FA_NUMBERS.keys(), key=len, reverse=True))
_EN_WEEKDAY_ALT = "|".join(sorted(_EN_WEEKDAYS.keys(), key=len, reverse=True))
_EN_FULL_WEEKDAY_ALT = "|".join(sorted(_EN_FULL_WEEKDAYS.keys(), key=len, reverse=True))
_EN_SHORT_WEEKDAY_ALT = "|".join(sorted(_EN_SHORT_WEEKDAYS.keys(), key=len, reverse=True))
_FA_WEEKDAY_ALT = "|".join(pat for pat, _ in _FA_WEEKDAY_PATTERNS)

_STOP_WORDS = frozenset(
    {
        "the",
        "next",
        "upcoming",
        "a",
        "an",
        "my",
        "our",
        "this",
        "meeting",
        "جلسه",
        "بعدی",
        "آینده",
        "این",
        "را",
        "در",
        "از",
    }
)


def _normalize_persian_letters(text: str) -> str:
    return text.replace("ي", "ی").replace("ك", "ک")


def _parse_int_word(token: str, lang: str) -> int | None:
    cleaned = token.strip().lower()
    if cleaned.isdigit():
        return int(cleaned)
    if lang == "fa":
        return _FA_NUMBERS.get(cleaned) or _EN_NUMBERS.get(cleaned)
    return _EN_NUMBERS.get(cleaned) or _FA_NUMBERS.get(cleaned)


def _parse_fa_weekday(text: str) -> int | None:
    for pattern, weekday in _FA_WEEKDAY_PATTERNS:
        if re.fullmatch(pattern, text.strip()):
            return weekday
    return None


def _parse_meeting_start_utc(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        if value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc)
    if isinstance(value, str) and value.strip():
        raw = value.strip()
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        parsed = datetime.fromisoformat(raw)
        if parsed.tzinfo is None:
            return parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)
    return None


def _normalize_meeting_text(text: str) -> str:
    cleaned = normalize_persian_digits(_normalize_persian_letters(text))
    cleaned = cleaned.replace("\u200c", " ").lower()
    cleaned = re.sub(r"[^\w\u0600-\u06FF]+", " ", cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()


def _meeting_tokens(text: str) -> set[str]:
    norm = _normalize_meeting_text(text)
    return {tok for tok in norm.split(" ") if tok and tok not in _STOP_WORDS}


def _apply_ampm(hour: int, ampm: str | None) -> int | None:
    if ampm is None:
        return hour if 0 <= hour <= 23 else None
    suffix = ampm.lower()
    if not 1 <= hour <= 12:
        return None
    if suffix == "am":
        return 0 if hour == 12 else hour
    if suffix == "pm":
        return 12 if hour == 12 else hour + 12
    return None


def _extract_time_of_day(
    text_lower: str,
    *,
    lang: str,
    work_start_hour: int,
    base_local: datetime | None,
) -> tuple[int, int, str | None, bool]:
    """Return (hour, minute, disclosed_default, explicit_found)."""
    # Explicit clock time (EN: "at 9:30 am", "at 14:30", "at 10"; FA: "ساعت 09:30", "ساعت 10")
    if lang == "fa":
        m = re.search(
            r"ساعت\s*(\d{1,2})(?::(\d{2}))?(?:\s*(صبح|بعد[\s\u200c]*از[\s\u200c]*ظهر|عصر|شب|am|pm))?",
            text_lower,
        )
        if m:
            raw_h = int(m.group(1))
            minute = int(m.group(2) or 0)
            period = m.group(3)
            if period in ("am", "pm"):
                hour = _apply_ampm(raw_h, period)
            elif period and ("بعد" in period or "عصر" in period or "شب" in period):
                hour = raw_h + 12 if 1 <= raw_h < 12 else raw_h
            else:
                hour = raw_h
            if hour is not None and 0 <= hour <= 23 and 0 <= minute <= 59:
                return hour, minute, None, True
    else:
        m = re.search(
            r"\bat\s+(\d{1,2})(?::(\d{2}))?(?:\s*(am|pm))?\b",
            text_lower,
        )
        if m:
            raw_h = int(m.group(1))
            minute = int(m.group(2) or 0)
            hour = _apply_ampm(raw_h, m.group(3))
            if hour is not None and 0 <= minute <= 59:
                return hour, minute, None, True

    # Daypart words
    if lang == "fa":
        if re.search(r"بعد[\s\u200c]*از[\s\u200c]*ظهر", text_lower):
            return (
                14,
                0,
                "مقدار «بعدازظهر» به صورت پیش‌فرض ساعت ۱۴:۰۰ به وقت تهران در نظر گرفته شد.",
                True,
            )
        if re.search(r"\bعصر\b|(?<!\S)عصر(?!\S)", text_lower):
            return (
                18,
                0,
                "مقدار «عصر» به صورت پیش‌فرض ساعت ۱۸:۰۰ به وقت تهران در نظر گرفته شد.",
                True,
            )
        if re.search(r"\bصبح\b|(?<!\S)صبح(?!\S)", text_lower):
            return (
                work_start_hour,
                0,
                f"مقدار «صبح» به صورت پیش‌فرض ساعت {work_start_hour:02d}:۰۰ به وقت تهران در نظر گرفته شد.",
                True,
            )
    else:
        if re.search(r"\bafternoon\b", text_lower):
            return 14, 0, "Defaulted 'afternoon' to 14:00 local time.", True
        if re.search(r"\bevening\b", text_lower):
            return 18, 0, "Defaulted 'evening' to 18:00 local time.", True
        if re.search(r"\bmorning\b", text_lower):
            return (
                work_start_hour,
                0,
                f"Defaulted 'morning' to {work_start_hour:02d}:00 local time (configured work start).",
                True,
            )

    if base_local is not None:
        return base_local.hour, base_local.minute, None, False

    if lang == "fa":
        return (
            work_start_hour,
            0,
            f"زمان مشخص نشده بود؛ به صورت پیش‌فرض ساعت {work_start_hour:02d}:۰۰ در نظر گرفته شد.",
            False,
        )
    return (
        work_start_hour,
        0,
        f"No time specified; defaulted to {work_start_hour:02d}:00 local time (configured work start).",
        False,
    )


@dataclass
class ScheduleParseResult:
    kind: str
    trigger_at_utc: datetime | None = None
    shift_days: int | None = None
    recurrence: dict[str, Any] | None = None
    condition_spec: dict[str, Any] | None = None
    meeting_query: str | None = None
    meeting_offset_minutes: int | None = None
    matched_meeting_id: str | None = None
    ambiguous: bool = False
    clarification_question: str | None = None
    disclosed_default: str | None = None
    language: str = "en"
    confidence: float = 0.9


class NaturalLanguageScheduler:
    """Deterministic bilingual (EN/FA, Gregorian/Jalali) natural-language schedule parser."""

    def __init__(self, calendar: BusinessCalendar, clock: Clock) -> None:
        self.calendar = calendar
        self.clock = clock

    def _to_local(self, dt: datetime) -> datetime:
        tz = self.calendar.tzinfo()
        if dt.tzinfo is None:
            return dt.replace(tzinfo=timezone.utc).astimezone(tz)
        return dt.astimezone(tz)

    def _combine_local_to_utc(self, target_date: date, hour: int, minute: int) -> datetime:
        tz = self.calendar.tzinfo()
        return datetime.combine(target_date, time(hour=hour, minute=minute), tzinfo=tz).astimezone(
            timezone.utc
        )

    def _next_working_morning_local(self, now_local: datetime) -> datetime:
        tz = self.calendar.tzinfo()
        next_day = self.calendar.add_working_days(now_local, 1).date()
        return datetime.combine(
            next_day, time(hour=self.calendar.work_start_hour, minute=0), tzinfo=tz
        )

    def parse(
        self,
        instruction: str,
        reference_meetings: list[dict[str, Any]] | None = None,
        base_due_utc: datetime | None = None,
    ) -> ScheduleParseResult:
        raw = (instruction or "").strip()
        language = "fa" if detect_text_direction(raw) == "rtl" else "en"
        if not raw:
            return self._ambiguous_result(language, self._to_local(self.clock.now_utc()))

        normalized = normalize_persian_digits(_normalize_persian_letters(raw))
        normalized = re.sub(r"[ \t]+", " ", normalized).strip(" .!?،؟")
        lower = normalized.lower()

        now_utc = self.clock.now_utc()
        now_local = self._to_local(now_utc)
        base_local = self._to_local(base_due_utc) if base_due_utc is not None else None

        for parser_fn in (
            lambda: self._parse_condition(normalized, lower, language),
            lambda: self._parse_meeting_relative(
                normalized, lower, language, reference_meetings, now_utc
            ),
            lambda: self._parse_recurring(lower, language, now_local),
            lambda: self._parse_explicit_date(lower, language, base_local),
            lambda: self._parse_working_days(lower, language, now_local),
            lambda: self._parse_relative_shift(lower, language, base_local),
            lambda: self._parse_tomorrow(lower, language, now_local),
            lambda: self._parse_weekday(lower, language, now_local, base_local),
        ):
            result = parser_fn()
            if result is not None:
                return result

        return self._ambiguous_result(language, now_local)

    def _parse_condition(
        self, normalized: str, lower: str, language: str
    ) -> ScheduleParseResult | None:
        # 1. Combined: all predecessors closed AND successor still open
        combined_en = re.search(
            r"all\s+predecessors\s+are\s+(?:closed|completed|done).*?"
            r"but\s+only\s+if\s+(.+?)\s+is\s+(?:still\s+)?open",
            lower,
        )
        if combined_en:
            succ_keys = extract_jira_keys(normalized[combined_en.start(1) : combined_en.end(1)])
            successor_key = succ_keys[0] if succ_keys else "successor"
            return ScheduleParseResult(
                kind="condition",
                condition_spec={
                    "type": "and",
                    "conditions": [
                        {
                            "type": "all_predecessors_closed",
                            "target_statuses": list(_CLOSED_STATUSES),
                        },
                        {
                            "type": "not",
                            "condition": {
                                "type": "jira_status",
                                "issue_key": successor_key,
                                "target_statuses": list(_CLOSED_STATUSES),
                            },
                        },
                    ],
                },
                language=language,
                confidence=0.95,
            )

        # 2. All predecessors closed / completed / done
        if re.search(
            r"all\s+predecessors\s+are\s+(?:closed|completed|done)", lower
        ) or re.search(r"همه\s+پیش[\s\u200c]*نیازها\s+(?:بسته|تکمیل|انجام)", lower):
            return ScheduleParseResult(
                kind="condition",
                condition_spec={
                    "type": "all_predecessors_closed",
                    "target_statuses": list(_CLOSED_STATUSES),
                },
                language=language,
                confidence=0.92,
            )

        # 3. Unanswered elapsed
        unans_en = re.search(
            rf"(?:nobody|no\s+one)\s+(?:replies|responds|answers)\s+(?:within|in)\s+(\d+|{_EN_NUM_ALT})\s*(hours?|hrs?|days?)",
            lower,
        )
        if unans_en:
            qty = _parse_int_word(unans_en.group(1), "en")
            if qty is not None:
                unit = unans_en.group(2)
                hours = qty * 24 if unit.startswith("day") else qty
                return ScheduleParseResult(
                    kind="condition",
                    condition_spec={"type": "unanswered_elapsed", "hours": hours},
                    language=language,
                    confidence=0.94,
                )

        unans_fa = re.search(
            rf"(?:تا|ظرف)\s*(\d+|{_FA_NUM_ALT})\s*(ساعت|روز)\s*(?:کسی|هیچکس|هیچ\s*کس)\s*(?:پاسخ|جواب)",
            lower,
        )
        if unans_fa:
            qty = _parse_int_word(unans_fa.group(1), "fa")
            if qty is not None:
                hours = qty * 24 if unans_fa.group(2) == "روز" else qty
                return ScheduleParseResult(
                    kind="condition",
                    condition_spec={"type": "unanswered_elapsed", "hours": hours},
                    language=language,
                    confidence=0.92,
                )

        # 4. Capacity exceeds threshold
        cap_en = re.search(r"capacity\s+exceeds\s+(\d+(?:\.\d+)?)\s*%?", lower)
        if cap_en:
            return ScheduleParseResult(
                kind="condition",
                condition_spec={
                    "type": "capacity_exceeds",
                    "threshold_pct": float(cap_en.group(1)),
                },
                language=language,
                confidence=0.95,
            )

        # 5. Jira issue closed / resolved / done / completed (requires conditional cue)
        if (
            re.search(r"\b(?:when|if|once|until|after)\b", lower)
            and re.search(r"\b(?:closed|resolved|done|completed)\b", lower)
            and ("jira" in lower or "issue" in lower or extract_jira_keys(normalized))
        ):
            keys = extract_jira_keys(normalized)
            issue_key = keys[0] if keys else "current_issue"
            return ScheduleParseResult(
                kind="condition",
                condition_spec={
                    "type": "jira_status",
                    "issue_key": issue_key,
                    "target_statuses": list(_CLOSED_STATUSES),
                },
                language=language,
                confidence=0.92,
            )

        if (
            re.search(
                r"(?<![\u0600-\u06FFA-Za-z0-9\u200c])"
                r"(?:وقتی|اگر|بعد\s+از|پس\s+از|تا|چنانچه|زمانی\s+که)"
                r"(?![\u0600-\u06FFA-Za-z0-9\u200c])",
                lower,
            )
            and re.search(r"(?:بسته|تکمیل|حل)\s*(?:شد|شود)", lower)
            and ("جیرا" in lower or "issue" in lower or extract_jira_keys(normalized))
        ):
            keys = extract_jira_keys(normalized)
            issue_key = keys[0] if keys else "current_issue"
            return ScheduleParseResult(
                kind="condition",
                condition_spec={
                    "type": "jira_status",
                    "issue_key": issue_key,
                    "target_statuses": list(_CLOSED_STATUSES),
                },
                language=language,
                confidence=0.9,
            )

        # 6. Reply received from a specific person
        reply_en = re.search(
            r"\bwhen\s+([A-Za-z][A-Za-z0-9_.\- ]{0,40}?)\s+(?:responds|replies|answers)\b",
            normalized,
            re.IGNORECASE,
        )
        if reply_en:
            person = reply_en.group(1).strip()
            if person.lower() not in {"nobody", "no one", "someone", "anyone"}:
                return ScheduleParseResult(
                    kind="condition",
                    condition_spec={"type": "reply_received", "from_person": person},
                    language=language,
                    confidence=0.92,
                )

        # 7. Sprint monitor
        if re.search(r"until\s+(?:the\s+)?end\s+of\s+(?:the\s+)?sprint", lower) or re.search(
            r"تا\s+پایان\s+اسپرینت", lower
        ):
            return ScheduleParseResult(
                kind="condition",
                condition_spec={"type": "sprint_monitor"},
                language=language,
                confidence=0.9,
            )

        return None

    def _parse_meeting_relative(
        self,
        normalized: str,
        lower: str,
        language: str,
        reference_meetings: list[dict[str, Any]] | None,
        now_utc: datetime,
    ) -> ScheduleParseResult | None:
        offset_minutes: int | None = None
        meeting_query: str | None = None
        disclosed_default: str | None = None

        # Persian with explicit offset: "30 دقیقه قبل از جلسه ..."
        fa_off = re.search(
            rf"(\d+|{_FA_NUM_ALT})\s*(دقیقه|ساعت)\s*(قبل|پیش|بعد)\s+از\s+(?:جلسه\s+)?(.+)",
            normalized,
        )
        if fa_off:
            qty = _parse_int_word(fa_off.group(1), "fa")
            if qty is not None:
                mult = 60 if fa_off.group(2) == "ساعت" else 1
                sign = 1 if fa_off.group(3) == "بعد" else -1
                offset_minutes = sign * qty * mult
                meeting_query = fa_off.group(4).strip()

        # Persian without explicit offset: "قبل از جلسه ..." / "در حین جلسه ..." / "بعد از جلسه ..."
        if meeting_query is None:
            fa_rel = re.search(
                r"(قبل|پیش|بعد|در\s*حین|حین)\s+(?:از\s+)?جلسه\s+(.+)",
                normalized,
            )
            if fa_rel:
                rel = fa_rel.group(1)
                meeting_query = fa_rel.group(2).strip()
                if "حین" in rel:
                    offset_minutes = 0
                elif "بعد" in rel:
                    offset_minutes = 15
                    disclosed_default = (
                        "فاصله زمانی مشخص نبود؛ به صورت پیش‌فرض ۱۵ دقیقه بعد از جلسه در نظر گرفته شد."
                    )
                else:
                    offset_minutes = -15
                    disclosed_default = (
                        "فاصله زمانی مشخص نبود؛ به صورت پیش‌فرض ۱۵ دقیقه قبل از جلسه در نظر گرفته شد."
                    )

        # English with explicit offset: "30 minutes before the sprint review"
        if meeting_query is None:
            en_off = re.search(
                rf"(\d+|{_EN_NUM_ALT})\s*(minutes?|mins?|hours?|hrs?)\s+(before|after)\s+(?:the\s+)?(?:next\s+)?(.+)",
                normalized,
                re.IGNORECASE,
            )
            if en_off:
                qty = _parse_int_word(en_off.group(1), "en")
                if qty is not None:
                    mult = 60 if en_off.group(2).lower().startswith(("hour", "hr")) else 1
                    sign = 1 if en_off.group(3).lower() == "after" else -1
                    offset_minutes = sign * qty * mult
                    meeting_query = en_off.group(4).strip()

        # English without explicit offset: "before/during/after the next ... meeting/review/..."
        if meeting_query is None:
            en_rel = re.search(
                r"\b(before|during|after)\s+(?:the\s+)?(?:next\s+)?(.+?\b(?:meeting|review|sync|standup|planning|retro|demo|call))\b",
                normalized,
                re.IGNORECASE,
            )
            if en_rel:
                rel = en_rel.group(1).lower()
                meeting_query = en_rel.group(2).strip()
                if rel == "during":
                    offset_minutes = 0
                elif rel == "after":
                    offset_minutes = 15
                    disclosed_default = (
                        "No offset specified; defaulted to 15 minutes after the meeting."
                    )
                else:
                    offset_minutes = -15
                    disclosed_default = (
                        "No offset specified; defaulted to 15 minutes before the meeting."
                    )

        if meeting_query is None or offset_minutes is None:
            return None

        match = self._match_meeting(
            meeting_query,
            reference_meetings,
            now_utc,
            require_upcoming=True,
        )
        if match is None:
            if language == "fa":
                question = f"جلسه فعالی منطبق با «{meeting_query}» پیدا نشد. لطفاً زمان دقیق یا نام جلسه دیگری را مشخص کنید."
            else:
                question = (
                    f"No active matching meeting was found for '{meeting_query}'. "
                    "Please specify an exact date/time or choose an existing meeting."
                )
            return ScheduleParseResult(
                kind="meeting_relative",
                trigger_at_utc=None,
                meeting_query=meeting_query,
                meeting_offset_minutes=offset_minutes,
                matched_meeting_id=None,
                ambiguous=True,
                clarification_question=question,
                disclosed_default=disclosed_default,
                language=language,
                confidence=0.35,
            )

        matched_id, start_utc = match
        trigger_at_utc = start_utc + timedelta(minutes=offset_minutes)
        return ScheduleParseResult(
            kind="meeting_relative",
            trigger_at_utc=trigger_at_utc,
            meeting_query=meeting_query,
            meeting_offset_minutes=offset_minutes,
            matched_meeting_id=matched_id,
            ambiguous=False,
            disclosed_default=disclosed_default,
            language=language,
            confidence=0.92,
        )

    @staticmethod
    def _match_meeting(
        query: str,
        reference_meetings: list[dict[str, Any]] | None,
        now_utc: datetime,
        *,
        require_upcoming: bool = True,
    ) -> tuple[str, datetime] | None:
        if not reference_meetings:
            return None
        query_tokens = _meeting_tokens(query)
        if not query_tokens:
            return None
        candidates: list[tuple[int, datetime, str]] = []
        for meeting in reference_meetings:
            if meeting.get("cancelled", False):
                continue
            title = str(meeting.get("title") or meeting.get("subject") or "")
            start_utc = _parse_meeting_start_utc(meeting.get("start_utc"))
            meeting_id = str(meeting.get("id") or "")
            if not meeting_id or start_utc is None:
                continue
            if require_upcoming and start_utc < now_utc:
                continue
            title_tokens = _meeting_tokens(title)
            if query_tokens.issubset(title_tokens):
                # Prefer upcoming meetings (bucket 0) over past ones (bucket 1), earliest first.
                bucket = 0 if start_utc >= now_utc else 1
                candidates.append((bucket, start_utc, meeting_id))
        if not candidates:
            return None
        candidates.sort(key=lambda item: (item[0], item[1]))
        _, best_start, best_id = candidates[0]
        return best_id, best_start

    def _parse_recurring(
        self, lower: str, language: str, now_local: datetime
    ) -> ScheduleParseResult | None:
        # English daily: "every morning at 8:30", "every day at 9", "daily at 9:30"
        m_daily_en = re.search(
            r"\b(?:every\s+(morning|day|afternoon|evening)|daily)\b", lower
        )
        if m_daily_en:
            hour, minute, disclosed, _ = _extract_time_of_day(
                lower,
                lang="en",
                work_start_hour=self.calendar.work_start_hour,
                base_local=None,
            )
            candidate = datetime.combine(
                now_local.date(),
                time(hour=hour, minute=minute),
                tzinfo=self.calendar.tzinfo(),
            )
            if candidate <= now_local:
                candidate = candidate + timedelta(days=1)
            return ScheduleParseResult(
                kind="recurring",
                trigger_at_utc=candidate.astimezone(timezone.utc),
                recurrence={
                    "freq": "daily",
                    "hour": hour,
                    "minute": minute,
                    "tz": self.calendar.tz_name,
                },
                disclosed_default=disclosed,
                language=language,
                confidence=0.92,
            )

        # English weekly: "every Monday at 9"
        m_weekly_en = re.search(rf"\bevery\s+({_EN_WEEKDAY_ALT})\b", lower)
        if m_weekly_en:
            weekday = _EN_WEEKDAYS[m_weekly_en.group(1)]
            hour, minute, disclosed, _ = _extract_time_of_day(
                lower,
                lang="en",
                work_start_hour=self.calendar.work_start_hour,
                base_local=None,
            )
            base_time = datetime.combine(
                now_local.date(),
                time(hour=hour, minute=minute),
                tzinfo=self.calendar.tzinfo(),
            )
            candidate = self.calendar.next_weekday(
                base_time, weekday, strictly_future=False
            )
            if candidate <= now_local:
                candidate = candidate + timedelta(days=7)
            return ScheduleParseResult(
                kind="recurring",
                trigger_at_utc=candidate.astimezone(timezone.utc),
                recurrence={
                    "freq": "weekly",
                    "weekday": weekday,
                    "hour": hour,
                    "minute": minute,
                    "tz": self.calendar.tz_name,
                },
                disclosed_default=disclosed,
                language=language,
                confidence=0.92,
            )

        # Persian daily: "هر روز ساعت ۸:۳۰", "هر صبح ساعت ۸:۳۰"
        if re.search(r"هر\s+(?:روز|صبح|بعد[\s\u200c]*از[\s\u200c]*ظهر|عصر)", lower):
            hour, minute, disclosed, _ = _extract_time_of_day(
                lower,
                lang="fa",
                work_start_hour=self.calendar.work_start_hour,
                base_local=None,
            )
            candidate = datetime.combine(
                now_local.date(),
                time(hour=hour, minute=minute),
                tzinfo=self.calendar.tzinfo(),
            )
            if candidate <= now_local:
                candidate = candidate + timedelta(days=1)
            return ScheduleParseResult(
                kind="recurring",
                trigger_at_utc=candidate.astimezone(timezone.utc),
                recurrence={
                    "freq": "daily",
                    "hour": hour,
                    "minute": minute,
                    "tz": self.calendar.tz_name,
                },
                disclosed_default=disclosed,
                language=language,
                confidence=0.92,
            )

        # Persian weekly: "هر دوشنبه ساعت ۹"
        m_weekly_fa = re.search(rf"هر\s+({_FA_WEEKDAY_ALT})", lower)
        if m_weekly_fa:
            weekday = _parse_fa_weekday(m_weekly_fa.group(1))
            if weekday is not None:
                hour, minute, disclosed, _ = _extract_time_of_day(
                    lower,
                    lang="fa",
                    work_start_hour=self.calendar.work_start_hour,
                    base_local=None,
                )
                base_time = datetime.combine(
                    now_local.date(),
                    time(hour=hour, minute=minute),
                    tzinfo=self.calendar.tzinfo(),
                )
                candidate = self.calendar.next_weekday(
                    base_time, weekday, strictly_future=False
                )
                if candidate <= now_local:
                    candidate = candidate + timedelta(days=7)
                return ScheduleParseResult(
                    kind="recurring",
                    trigger_at_utc=candidate.astimezone(timezone.utc),
                    recurrence={
                        "freq": "weekly",
                        "weekday": weekday,
                        "hour": hour,
                        "minute": minute,
                        "tz": self.calendar.tz_name,
                    },
                    disclosed_default=disclosed,
                    language=language,
                    confidence=0.92,
                )

        return None

    def _parse_explicit_date(
        self, lower: str, language: str, base_local: datetime | None
    ) -> ScheduleParseResult | None:
        m = re.search(
            r"\b(\d{4})[/-](\d{1,2})[/-](\d{1,2})\b(?:\s*(?:ساعت|at)?\s*(\d{1,2})(?::(\d{2}))?(?:\s*(am|pm))?)?",
            lower,
        )
        if not m:
            return None
        year, month, day = int(m.group(1)), int(m.group(2)), int(m.group(3))
        try:
            if 1300 <= year <= 1599:
                greg_date = self.calendar.jalali_to_gregorian(year, month, day)
                result_lang = "fa" if language == "fa" or "ساعت" in lower else language
            elif year >= 1900:
                greg_date = date(year, month, day)
                result_lang = language
            else:
                return None
        except ValueError:
            question = (
                f"تاریخ «{year}/{month:02d}/{day:02d}» معتبر نیست. لطفاً تاریخ صحیح را وارد کنید."
                if language == "fa"
                else f"The date {year:04d}-{month:02d}-{day:02d} is invalid. Please provide a valid date."
            )
            return ScheduleParseResult(
                kind="ambiguous",
                ambiguous=True,
                clarification_question=question,
                language=language,
                confidence=0.2,
            )

        if m.group(4) is not None:
            raw_h = int(m.group(4))
            minute = int(m.group(5) or 0)
            hour = _apply_ampm(raw_h, m.group(6))
            if hour is None or not 0 <= minute <= 59:
                return self._ambiguous_result(result_lang, self._to_local(self.clock.now_utc()))
            disclosed = None
        else:
            hour, minute, disclosed, _ = _extract_time_of_day(
                lower,
                lang=result_lang,
                work_start_hour=self.calendar.work_start_hour,
                base_local=base_local,
            )

        return ScheduleParseResult(
            kind="time",
            trigger_at_utc=self._combine_local_to_utc(greg_date, hour, minute),
            disclosed_default=disclosed,
            language=result_lang,
            confidence=0.96,
        )

    def _parse_working_days(
        self, lower: str, language: str, now_local: datetime
    ) -> ScheduleParseResult | None:
        m_en = re.search(
            rf"\bin\s+(\d+|{_EN_NUM_ALT})\s+(?:working|business)\s+days?\b", lower
        )
        if m_en:
            qty = _parse_int_word(m_en.group(1), "en")
            if qty is not None:
                target_local = self.calendar.add_working_days(now_local, qty)
                if re.search(r"\bat\s+\d{1,2}|\bmorning\b|\bafternoon\b|\bevening\b", lower):
                    hour, minute, disclosed, _ = _extract_time_of_day(
                        lower,
                        lang="en",
                        work_start_hour=self.calendar.work_start_hour,
                        base_local=target_local,
                    )
                    target_utc = self._combine_local_to_utc(target_local.date(), hour, minute)
                else:
                    disclosed = None
                    target_utc = target_local.astimezone(timezone.utc)
                return ScheduleParseResult(
                    kind="time",
                    trigger_at_utc=target_utc,
                    disclosed_default=disclosed,
                    language=language,
                    confidence=0.93,
                )

        m_fa = re.search(
            rf"(?:در\s+)?(\d+|{_FA_NUM_ALT})\s+روز\s+کاری(?:\s+(?:دیگر|دیگه|بعد))?",
            lower,
        )
        if m_fa:
            qty = _parse_int_word(m_fa.group(1), "fa")
            if qty is not None:
                target_local = self.calendar.add_working_days(now_local, qty)
                if re.search(r"ساعت\s*\d|صبح|بعد[\s\u200c]*از[\s\u200c]*ظهر|عصر", lower):
                    hour, minute, disclosed, _ = _extract_time_of_day(
                        lower,
                        lang="fa",
                        work_start_hour=self.calendar.work_start_hour,
                        base_local=target_local,
                    )
                    target_utc = self._combine_local_to_utc(target_local.date(), hour, minute)
                else:
                    disclosed = None
                    target_utc = target_local.astimezone(timezone.utc)
                return ScheduleParseResult(
                    kind="time",
                    trigger_at_utc=target_utc,
                    disclosed_default=disclosed,
                    language=language,
                    confidence=0.93,
                )

        return None

    def _parse_relative_shift(
        self, lower: str, language: str, base_local: datetime | None
    ) -> ScheduleParseResult | None:
        m_en = re.search(
            rf"\b(\d+|{_EN_NUM_ALT})\s+days?\s+(earlier|sooner|before|later|after)\b",
            lower,
        )
        if m_en:
            qty = _parse_int_word(m_en.group(1), "en")
            if qty is not None:
                direction = -1 if m_en.group(2) in ("earlier", "sooner", "before") else 1
                shift = direction * qty
                trigger = (
                    (base_local + timedelta(days=shift)).astimezone(timezone.utc)
                    if base_local is not None
                    else None
                )
                return ScheduleParseResult(
                    kind="relative_shift",
                    trigger_at_utc=trigger,
                    shift_days=shift,
                    language=language,
                    confidence=0.94,
                )

        m_fa = re.search(
            rf"(\d+|{_FA_NUM_ALT})\s+روز\s+(زودتر|جلوتر|قبل[\s\u200c]*تر|دیرتر|بعدتر|عقب[\s\u200c]*تر)",
            lower,
        )
        if m_fa:
            qty = _parse_int_word(m_fa.group(1), "fa")
            if qty is not None:
                word = m_fa.group(2)
                direction = -1 if any(k in word for k in ("زود", "جلو", "قبل")) else 1
                shift = direction * qty
                trigger = (
                    (base_local + timedelta(days=shift)).astimezone(timezone.utc)
                    if base_local is not None
                    else None
                )
                return ScheduleParseResult(
                    kind="relative_shift",
                    trigger_at_utc=trigger,
                    shift_days=shift,
                    language=language,
                    confidence=0.94,
                )

        return None

    def _parse_tomorrow(
        self, lower: str, language: str, now_local: datetime
    ) -> ScheduleParseResult | None:
        if re.search(r"\btomorrow\b", lower):
            hour, minute, disclosed, _ = _extract_time_of_day(
                lower,
                lang="en",
                work_start_hour=self.calendar.work_start_hour,
                base_local=None,
            )
            target_date = now_local.date() + timedelta(days=1)
            return ScheduleParseResult(
                kind="time",
                trigger_at_utc=self._combine_local_to_utc(target_date, hour, minute),
                disclosed_default=disclosed,
                language=language,
                confidence=0.95,
            )

        if re.search(r"(?<!\S)فردا(?!\S)", lower):
            hour, minute, disclosed, _ = _extract_time_of_day(
                lower,
                lang="fa",
                work_start_hour=self.calendar.work_start_hour,
                base_local=None,
            )
            target_date = now_local.date() + timedelta(days=1)
            return ScheduleParseResult(
                kind="time",
                trigger_at_utc=self._combine_local_to_utc(target_date, hour, minute),
                disclosed_default=disclosed,
                language=language,
                confidence=0.95,
            )

        return None

    def _parse_weekday(
        self,
        lower: str,
        language: str,
        now_local: datetime,
        base_local: datetime | None,
    ) -> ScheduleParseResult | None:
        m_en = re.search(
            rf"\b(?:(?:postpone|move|push|defer)(?:\s+this)?\s+)?(?:until\s+|on\s+|to\s+|by\s+|this\s+)?(?:next\s+)?({_EN_FULL_WEEKDAY_ALT})\b",
            lower,
        )
        if m_en is None:
            m_en = re.search(
                rf"\b(?:next|this|on|until|to|by)\s+({_EN_SHORT_WEEKDAY_ALT})\b",
                lower,
            )
        if m_en and "every" not in lower:
            weekday = _EN_WEEKDAYS[m_en.group(1)]
            target_local = self.calendar.next_weekday(
                now_local, weekday, strictly_future=True
            )
            hour, minute, disclosed, _ = _extract_time_of_day(
                lower,
                lang="en",
                work_start_hour=self.calendar.work_start_hour,
                base_local=base_local,
            )
            return ScheduleParseResult(
                kind="time",
                trigger_at_utc=self._combine_local_to_utc(target_local.date(), hour, minute),
                disclosed_default=disclosed,
                language=language,
                confidence=0.9,
            )

        m_fa = re.search(
            rf"(?<![\u0600-\u06FFA-Za-z0-9\u200c])(?:تا\s+)?({_FA_WEEKDAY_ALT})(?![\u0600-\u06FFA-Za-z0-9\u200c])(?:\s+(?:هفته\s+)?(?:بعد|آینده))?",
            lower,
        )
        if m_fa and not lower.startswith("هر "):
            weekday = _parse_fa_weekday(m_fa.group(1))
            if weekday is not None:
                target_local = self.calendar.next_weekday(
                    now_local, weekday, strictly_future=True
                )
                hour, minute, disclosed, _ = _extract_time_of_day(
                    lower,
                    lang="fa",
                    work_start_hour=self.calendar.work_start_hour,
                    base_local=base_local,
                )
                return ScheduleParseResult(
                    kind="time",
                    trigger_at_utc=self._combine_local_to_utc(
                        target_local.date(), hour, minute
                    ),
                    disclosed_default=disclosed,
                    language=language,
                    confidence=0.9,
                )

        return None

    def _ambiguous_result(self, language: str, now_local: datetime) -> ScheduleParseResult:
        suggested = self._next_working_morning_local(now_local)
        if language == "fa":
            return ScheduleParseResult(
                kind="ambiguous",
                trigger_at_utc=None,
                ambiguous=True,
                clarification_question=(
                    "زمان دقیق مشخص نیست. چه زمانی یادآوری کنم؟ مثلاً «فردا ساعت ۰۹:۰۰» یا «سه روز کاری دیگر»."
                ),
                disclosed_default=(
                    f"پیشنهاد پیش‌فرض در صورت تأیید: اولین روز کاری بعد ({suggested.date().isoformat()}) "
                    f"ساعت {suggested.hour:02d}:{suggested.minute:02d} به وقت تهران."
                ),
                language="fa",
                confidence=0.2,
            )
        return ScheduleParseResult(
            kind="ambiguous",
            trigger_at_utc=None,
            ambiguous=True,
            clarification_question=(
                "When exactly would you like to be reminded (for example, 'tomorrow at 09:00' "
                "or 'in 3 working days')?"
            ),
            disclosed_default=(
                f"Suggested default if confirmed: next working morning ({suggested.date().isoformat()}) "
                f"at {suggested.hour:02d}:{suggested.minute:02d} {self.calendar.tz_name}."
            ),
            language="en",
            confidence=0.2,
        )
