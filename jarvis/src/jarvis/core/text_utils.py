from __future__ import annotations

import re
from typing import Literal
import uuid

_JIRA_KEY_RE = re.compile(r"\b[A-Z][A-Z0-9_]{1,15}-\d+\b")
_LATIN_LETTER_RE = re.compile(r"[A-Za-z]")
# Persian/Arabic script letters excluding Persian/Arabic-Indic digits and punctuation.
_RTL_LETTER_RE = re.compile(
    r"[\u0621-\u064A\u066E-\u06D5\u06EE-\u06EF\u06FA-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]"
)

_PERSIAN_AND_ARABIC_TO_ASCII = str.maketrans(
    "۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩",
    "01234567890123456789",
)
_ASCII_TO_PERSIAN = str.maketrans("0123456789", "۰۱۲۳۴۵۶۷۸۹")
_HORIZONTAL_SPACE_RE = re.compile(r"[ \t\f\v]+")
_ZWNJ = "\u200c"
_TOPIC_PREFIX_RE = re.compile(
    r"^(?:\s*(?:re|fw|fwd|پاسخ|باز[\s\u200c]*ارسال)\s*[:：]\s*)+",
    re.IGNORECASE,
)


def normalize_conversation_topic(subject: str) -> str:
    """Strip leading RE:/FW:/FWD:/پاسخ:/بازارسال: prefixes while preserving ZWNJ."""
    cleaned = preserve_zwnj(subject or "").strip()
    if not cleaned:
        return ""
    stripped = _TOPIC_PREFIX_RE.sub("", cleaned).strip()
    return preserve_zwnj(stripped)


def detect_text_direction(text: str) -> Literal["rtl", "ltr"]:
    """Determine paragraph direction across the entire text, never just the first char."""
    if not text:
        return "ltr"
    rtl_count = len(_RTL_LETTER_RE.findall(text))
    if rtl_count == 0:
        return "ltr"
    latin_count = len(_LATIN_LETTER_RE.findall(text))
    total = rtl_count + latin_count
    if total > 0 and (rtl_count / total) >= 0.25:
        return "rtl"
    return "ltr"


def normalize_persian_digits(text: str) -> str:
    """Convert Persian and Arabic-Indic digits to ASCII 0-9 for parsing."""
    return text.translate(_PERSIAN_AND_ARABIC_TO_ASCII)


def to_persian_digits(text: str, preserve_codes: bool = True) -> str:
    """Convert ASCII digits to Persian digits, optionally preserving Jira issue keys."""
    if not preserve_codes:
        return text.translate(_ASCII_TO_PERSIAN)
    parts: list[str] = []
    pos = 0
    for match in _JIRA_KEY_RE.finditer(text):
        parts.append(text[pos : match.start()].translate(_ASCII_TO_PERSIAN))
        parts.append(match.group(0))
        pos = match.end()
    parts.append(text[pos:].translate(_ASCII_TO_PERSIAN))
    return "".join(parts)


def preserve_zwnj(text: str) -> str:
    """Normalize whitespace cleanly while strictly preserving U+200C (ZWNJ)."""
    if not text:
        return ""
    normalized_lines: list[str] = []
    for raw_line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        collapsed = _HORIZONTAL_SPACE_RE.sub(" ", raw_line).strip(" ")
        normalized_lines.append(collapsed)
    result = "\n".join(normalized_lines).strip("\n")
    # Sanity invariant: caller's ZWNJ characters are never stripped.
    assert result.count(_ZWNJ) == text.count(_ZWNJ)
    return result


def extract_jira_keys(text: str) -> list[str]:
    """Return deduplicated Jira-style keys in first-seen order."""
    seen: set[str] = set()
    keys: list[str] = []
    for key in _JIRA_KEY_RE.findall(text or ""):
        if key not in seen:
            seen.add(key)
            keys.append(key)
    return keys


def new_id(prefix: str = "") -> str:
    """Generate a unique identifier, optionally prefixed."""
    token = uuid.uuid4().hex
    if prefix:
        return f"{prefix}_{token[:16]}"
    return token
