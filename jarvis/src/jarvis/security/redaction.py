from __future__ import annotations

from collections.abc import Iterable
import re
from typing import Any

SENSITIVE_KEY_PATTERNS: frozenset[str] = frozenset(
    {
        "api_key",
        "apikey",
        "token",
        "secret",
        "password",
        "passwd",
        "authorization",
        "cookie",
        "body_text",
        "body_html",
        "quoted_content",
        "email_body",
        "attachment_content",
        "raw_email",
        "ssn",
        "national_id",
        "card_number",
    }
)

_SAFE_METRIC_KEYS: frozenset[str] = frozenset(
    {
        "tokens_in",
        "tokens_out",
        "token_count",
        "token_budget",
        "token_budget_per_request",
        "token_limit",
        "max_tokens",
    }
)

_REDACTED = "[REDACTED]"

_BEARER_RE = re.compile(r"(?i)\b(Bearer)\s+[A-Za-z0-9\-._~+/]+=*")
_BASIC_RE = re.compile(r"(?i)\b(Basic)\s+[A-Za-z0-9+/]+=*")
_SK_TOKEN_RE = re.compile(r"\bsk-[A-Za-z0-9_\-]{4,}")
_GHP_TOKEN_RE = re.compile(r"\bghp_[A-Za-z0-9]{4,}")
_KV_SECRET_RE = re.compile(
    r"(?i)\b(api[_-]?key|apikey|password|passwd|secret|token)(\s*[:=]\s*)"
    r"(?:\"[^\"]*\"|'[^']*'|[^\s,;&\"'}\]]+)"
)


_CAMEL_BOUNDARY_RE = re.compile(r"([a-z0-9])([A-Z])")
_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
_SENSITIVE_KEY_SEGMENT_TUPLES: tuple[tuple[str, ...], ...] = tuple(
    tuple(pattern.split("_")) for pattern in SENSITIVE_KEY_PATTERNS
)


def _is_sensitive_key(key: Any) -> bool:
    camel_split = _CAMEL_BOUNDARY_RE.sub(r"\1_\2", str(key))
    norm = _NON_ALNUM_RE.sub("_", camel_split.lower()).strip("_")
    if not norm or norm in _SAFE_METRIC_KEYS:
        return False
    segments = tuple(norm.split("_"))
    seg_count = len(segments)
    for pat_segments in _SENSITIVE_KEY_SEGMENT_TUPLES:
        pat_len = len(pat_segments)
        if pat_len <= seg_count:
            for idx in range(seg_count - pat_len + 1):
                if segments[idx : idx + pat_len] == pat_segments:
                    return True
    return False


class Redactor:
    """Redacts known secrets, credential tokens, and confidential email/PII fields."""

    def redact_text(self, text: str, known_secrets: Iterable[str] = ()) -> str:
        if not text:
            return text
        result = text
        # Replace longest secrets first so partial overlaps never leak trailing fragments.
        secrets = sorted({s for s in known_secrets if s}, key=len, reverse=True)
        for secret in secrets:
            if secret in result:
                result = result.replace(secret, _REDACTED)

        result = _BEARER_RE.sub(rf"\1 {_REDACTED}", result)
        result = _BASIC_RE.sub(rf"\1 {_REDACTED}", result)
        result = _SK_TOKEN_RE.sub(_REDACTED, result)
        result = _GHP_TOKEN_RE.sub(_REDACTED, result)
        result = _KV_SECRET_RE.sub(rf"\1\2{_REDACTED}", result)
        return result

    def redact_dict(self, data: Any, known_secrets: Iterable[str] = ()) -> Any:
        # Materialize once so generator inputs stay usable across recursion.
        secrets_tuple = tuple(s for s in known_secrets if s)
        if isinstance(data, dict):
            redacted: dict[Any, Any] = {}
            for key, value in data.items():
                if _is_sensitive_key(key):
                    redacted[key] = _REDACTED
                else:
                    redacted[key] = self.redact_dict(value, secrets_tuple)
            return redacted
        if isinstance(data, list):
            return [self.redact_dict(item, secrets_tuple) for item in data]
        if isinstance(data, tuple):
            return tuple(self.redact_dict(item, secrets_tuple) for item in data)
        if isinstance(data, str):
            return self.redact_text(data, secrets_tuple)
        return data
