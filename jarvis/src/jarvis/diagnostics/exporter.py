from __future__ import annotations

from collections.abc import Callable, Iterable
import json
import os
from pathlib import Path
import re
import tempfile
from typing import Any
import uuid
import zipfile

from jarvis.core.config import AppConfig
from jarvis.core.crypto import SecretStore, restrict_path_to_current_user
from jarvis.core.errors import JarvisError
from jarvis.diagnostics.checks import DiagnosticCenter
from jarvis.security.redaction import Redactor
from jarvis.storage.database import JarvisDatabase

_REDACTED = "[REDACTED]"
_REDACTED_EMAIL = "[REDACTED_EMAIL]"
_MAX_LOG_BYTES_PER_FILE = 256 * 1024
_MAX_ACTIVITY_ROWS = 200
_MAX_AUDIT_ROWS = 200

_SAFE_ACTIVITY_DETAIL_KEYS: frozenset[str] = frozenset(
    {
        "http_status",
        "status",
        "error_code",
        "component",
        "state",
        "mode",
        "count",
        "latency_ms",
        "duration_ms",
        "revision",
        "retries",
        "attempt",
        "fallback_used",
        "streamed",
        "model",
        "tokens_in",
        "tokens_out",
        "provider",
        "backend",
    }
)
_SAFE_AUDIT_DETAIL_KEYS: frozenset[str] = frozenset(
    {
        "reason",
        "error_code",
        "decision",
        "autonomy_level",
        "action_type",
        "source_trust",
        "operation_id",
        "status",
        "expired",
    }
)

# Exporter-level defense-in-depth scrubbers complementing Redactor.
_SAFE_KV_METRIC_NAMES: frozenset[str] = frozenset(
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
_ODBC_PWD_RE = re.compile(
    r"(?i)\b(pwd|password|passwd|passphrase)(\s*[:=]\s*)"
    r"(?:\{[^}]*\}|\"[^\"]*\"|'[^']*'|[^\s,;&\"'}\]]+)"
)
_EXTRA_KV_SECRET_RE = re.compile(
    r"(?i)\b((?:[a-z0-9]+[_.\-])*(?:pat|token|secret|api[_-]?key|apikey|password|passwd|pwd|authorization|cookie|credential|private[_-]?key|access[_-]?key|client[_-]?secret)(?:[_.\-][a-z0-9]+)*)(\s*[:=]\s*)"
    r"(?:\{[^}]*\}|\"[^\"]*\"|'[^']*'|[^\s,;&\"'}\]]+)"
)
_CONFIDENTIAL_CONTENT_KV_RE = re.compile(
    r"(?i)\b(body_text|body_html|quoted_content|email_body|attachment_content|raw_email|attachment|attachments|ssn|national_id|card_number)(\s*[:=]\s*)"
    r"(?:\"[^\"]*\"|'[^']*'|[^\r\n]+)"
)
_URL_USERINFO_RE = re.compile(r"(?i)\b(https?://)([^/\s:@]+:[^/\s@]+)@")
# Redact all email addresses EXCEPT Jarvis synthetic '@ai.invalid' virtual identities.
_REAL_EMAIL_RE = re.compile(
    r"\b[A-Za-z0-9._%+\-]+@(?!ai\.invalid\b)[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b"
)
_CARD_NUMBER_RE = re.compile(r"\b(?:\d{4}[-\s]){3}\d{4}\b")
_SSN_RE = re.compile(r"\b\d{3}-\d{2}-\d{4}\b")
_RESIDUAL_BEARER_RE = re.compile(r"(?i)\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9\-._~+/]+=*")
_RESIDUAL_SK_RE = re.compile(r"\bsk-[A-Za-z0-9_\-]{4,}")


def _replace_extra_kv(match: re.Match[str]) -> str:
    key = match.group(1)
    if key.lower().replace("-", "_") in _SAFE_KV_METRIC_NAMES:
        return match.group(0)
    return f"{key}{match.group(2)}{_REDACTED}"


def _to_pretty_json(obj: Any) -> str:
    return json.dumps(obj, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def _scrub_text(text: str, redactor: Redactor, known_secrets: tuple[str, ...]) -> str:
    if not text:
        return text
    result = redactor.redact_text(text, known_secrets=known_secrets)
    result = _URL_USERINFO_RE.sub(rf"\1{_REDACTED}@", result)
    result = _ODBC_PWD_RE.sub(rf"\1\2{_REDACTED}", result)
    result = _EXTRA_KV_SECRET_RE.sub(_replace_extra_kv, result)
    result = _CONFIDENTIAL_CONTENT_KV_RE.sub(rf"\1\2{_REDACTED}", result)
    result = _REAL_EMAIL_RE.sub(_REDACTED_EMAIL, result)
    result = _CARD_NUMBER_RE.sub(_REDACTED, result)
    result = _SSN_RE.sub(_REDACTED, result)
    # Run known_secrets replacement once more in case regex normalization exposed anything.
    for secret in sorted({s for s in known_secrets if s}, key=len, reverse=True):
        if secret in result:
            result = result.replace(secret, _REDACTED)
    return result


def _scrub_obj(obj: Any, redactor: Redactor, known_secrets: tuple[str, ...]) -> Any:
    redacted = redactor.redact_dict(obj, known_secrets=known_secrets)
    if isinstance(redacted, dict):
        return {k: _scrub_obj(v, redactor, known_secrets) for k, v in redacted.items()}
    if isinstance(redacted, list):
        return [_scrub_obj(item, redactor, known_secrets) for item in redacted]
    if isinstance(redacted, tuple):
        return [_scrub_obj(item, redactor, known_secrets) for item in redacted]
    if isinstance(redacted, str):
        return _scrub_text(redacted, redactor, known_secrets)
    return redacted


def _filter_detail_json(
    raw_json: str | None,
    allowed_keys: frozenset[str],
    redactor: Redactor,
    known_secrets: tuple[str, ...],
) -> dict[str, Any]:
    if not raw_json:
        return {}
    try:
        parsed = json.loads(raw_json)
    except (ValueError, json.JSONDecodeError):
        return {}
    if not isinstance(parsed, dict):
        return {}
    filtered: dict[str, Any] = {}
    for key, val in parsed.items():
        if str(key) not in allowed_keys:
            continue
        if isinstance(val, (str, int, float, bool)) or val is None:
            filtered[str(key)] = (
                _scrub_text(val, redactor, known_secrets) if isinstance(val, str) else val
            )
    return filtered


class DiagnosticExporter:
    """Produces previewable, strictly sanitized, deterministic diagnostic ZIP bundles."""

    def __init__(
        self,
        diagnostic_center: DiagnosticCenter,
        config: AppConfig,
        secret_store: SecretStore,
        db: JarvisDatabase,
        redactor: Redactor | None = None,
        log_paths: Iterable[Path] = (),
        extra_secrets_provider: Callable[[], Iterable[str]] | None = None,
    ) -> None:
        self.diagnostic_center = diagnostic_center
        self.config = config
        self.secret_store = secret_store
        self.db = db
        self.redactor = redactor or Redactor()
        self.log_paths: tuple[Path, ...] = tuple(Path(p) for p in log_paths)
        self.extra_secrets_provider = extra_secrets_provider

    def _collect_known_secrets(self) -> tuple[str, ...]:
        values = list(self.secret_store.known_secret_values())
        if callable(self.extra_secrets_provider):
            try:
                values.extend(self.extra_secrets_provider())
            except Exception:
                pass
        return tuple(dict.fromkeys(str(v) for v in values if v))

    def _collect_activity_and_audit_metadata(
        self, known_secrets: tuple[str, ...]
    ) -> dict[str, Any]:
        """Collect ONLY sanitized activity_log and audit_log metadata.

        NEVER reads captured_messages, assistant_messages, memories, approvals payloads,
        or attachments.
        """
        activity_rows: list[dict[str, Any]] = []
        audit_rows: list[dict[str, Any]] = []
        with self.db.transaction() as conn:
            act_cursor = conn.execute(
                """
                SELECT id, request_id, component, event_type, summary, duration_ms,
                       model_used, tokens_in, tokens_out, status, error_code,
                       detail_json, created_at
                FROM activity_log
                ORDER BY created_at DESC, id DESC
                LIMIT ?
                """,
                (_MAX_ACTIVITY_ROWS,),
            )
            for row in act_cursor.fetchall():
                activity_rows.append(
                    {
                        "id": str(row["id"]),
                        "request_id": str(row["request_id"] or ""),
                        "component": str(row["component"] or ""),
                        "event_type": str(row["event_type"] or ""),
                        "summary": _scrub_text(
                            str(row["summary"] or ""), self.redactor, known_secrets
                        ),
                        "duration_ms": row["duration_ms"],
                        "model_used": str(row["model_used"] or ""),
                        "tokens_in": int(row["tokens_in"] or 0),
                        "tokens_out": int(row["tokens_out"] or 0),
                        "status": str(row["status"] or ""),
                        "error_code": str(row["error_code"] or ""),
                        "metadata": _filter_detail_json(
                            row["detail_json"],
                            _SAFE_ACTIVITY_DETAIL_KEYS,
                            self.redactor,
                            known_secrets,
                        ),
                        "created_at": str(row["created_at"] or ""),
                    }
                )

            aud_cursor = conn.execute(
                """
                SELECT id, correlation_id, actor, action_type, target_id,
                       decision, autonomy_level, approval_id, detail_json, created_at
                FROM audit_log
                ORDER BY created_at DESC, id DESC
                LIMIT ?
                """,
                (_MAX_AUDIT_ROWS,),
            )
            for row in aud_cursor.fetchall():
                audit_rows.append(
                    {
                        "id": str(row["id"]),
                        "correlation_id": str(row["correlation_id"] or ""),
                        "actor": _scrub_text(
                            str(row["actor"] or ""), self.redactor, known_secrets
                        ),
                        "action_type": str(row["action_type"] or ""),
                        "target_id": _scrub_text(
                            str(row["target_id"] or ""), self.redactor, known_secrets
                        ),
                        "decision": str(row["decision"] or ""),
                        "autonomy_level": row["autonomy_level"],
                        "approval_id": str(row["approval_id"] or ""),
                        "metadata": _filter_detail_json(
                            row["detail_json"],
                            _SAFE_AUDIT_DETAIL_KEYS,
                            self.redactor,
                            known_secrets,
                        ),
                        "created_at": str(row["created_at"] or ""),
                    }
                )

        return {
            "excluded_tables": [
                "captured_messages",
                "assistant_messages",
                "memories",
                "memories_fts",
                "messages_fts",
                "memory_embeddings",
                "approvals",
            ],
            "activity_log": activity_rows,
            "audit_log": audit_rows,
        }

    def _collect_redacted_logs(self, known_secrets: tuple[str, ...]) -> str:
        if not self.log_paths:
            return "# No application log files configured for diagnostic export.\n"
        sections: list[str] = []
        for path in self.log_paths:
            header = f"=== {path.name} ==="
            if not path.is_file():
                sections.append(f"{header}\n[log file not found]")
                continue
            try:
                raw_bytes = path.read_bytes()
                if len(raw_bytes) > _MAX_LOG_BYTES_PER_FILE:
                    raw_bytes = raw_bytes[-_MAX_LOG_BYTES_PER_FILE:]
                text = raw_bytes.decode("utf-8", errors="replace")
            except OSError as exc:
                sections.append(
                    f"{header}\n[unable to read log: {_scrub_text(str(exc), self.redactor, known_secrets)}]"
                )
                continue
            redacted_lines = [
                _scrub_text(line, self.redactor, known_secrets)
                for line in text.splitlines()
            ]
            sections.append(header + "\n" + "\n".join(redacted_lines))
        return "\n\n".join(sections) + "\n"

    def _verify_no_leaks(
        self, bundle: dict[str, str], known_secrets: tuple[str, ...]
    ) -> None:
        non_empty_secrets = [s for s in known_secrets if s]
        for fname, content in bundle.items():
            for secret in non_empty_secrets:
                if secret in content:
                    raise JarvisError(
                        component="diagnostics.exporter",
                        code="DIAGNOSTIC_REDACTION_FAILED",
                        technical_message=(
                            f"Refused diagnostic export: secret leakage detected in {fname}."
                        ),
                        user_message="Diagnostic export aborted because sensitive data failed redaction.",
                    )
            if _RESIDUAL_BEARER_RE.search(content) or _RESIDUAL_SK_RE.search(content):
                raise JarvisError(
                    component="diagnostics.exporter",
                    code="DIAGNOSTIC_REDACTION_FAILED",
                    technical_message=(
                        f"Refused diagnostic export: residual credential token pattern detected in {fname}."
                    ),
                    user_message="Diagnostic export aborted because a credential token remained unredacted.",
                )

    def preview_bundle(self, probe_ai_network: bool = False) -> dict[str, str]:
        """Construct the exact sanitized file map that will be written into the diagnostic ZIP."""
        known_secrets = self._collect_known_secrets()
        now_iso = self.diagnostic_center.clock.iso_utc()
        # Deterministic correlation ID for identical (timestamp, mode, probe flag)
        # so preview_bundle() and immediate export_zip() match byte-for-byte.
        deterministic_corr_id = str(
            uuid.uuid5(
                uuid.NAMESPACE_URL,
                f"jarvis:diagnostics:{now_iso}:{self.config.mode}:{bool(probe_ai_network)}",
            )
        )
        report = self.diagnostic_center.run_all(
            probe_ai_network=probe_ai_network,
            correlation_id=deterministic_corr_id,
        )

        env_summary = _scrub_obj(report.environment_summary, self.redactor, known_secrets)
        config_sanitized = _scrub_obj(self.config.to_dict(), self.redactor, known_secrets)
        diag_report = _scrub_obj(report.to_dict(), self.redactor, known_secrets)
        integration_caps = _scrub_obj(
            report.integration_capabilities, self.redactor, known_secrets
        )
        activity_and_errors = _scrub_obj(
            self._collect_activity_and_audit_metadata(known_secrets),
            self.redactor,
            known_secrets,
        )
        logs_redacted = self._collect_redacted_logs(known_secrets)

        bundle: dict[str, str] = {
            "environment_summary.json": _to_pretty_json(env_summary),
            "config_sanitized.json": _to_pretty_json(config_sanitized),
            "diagnostic_report.json": _to_pretty_json(diag_report),
            "integration_capabilities.json": _to_pretty_json(integration_caps),
            "activity_and_errors_redacted.json": _to_pretty_json(activity_and_errors),
            "logs_redacted.txt": logs_redacted,
        }

        self._verify_no_leaks(bundle, known_secrets)
        return bundle

    def export_zip(
        self,
        dest_zip_path: Path,
        probe_ai_network: bool = False,
        *,
        bundle: dict[str, str] | None = None,
    ) -> Path:
        """Write preview_bundle() atomically into a deterministic current-user-restricted ZIP."""
        dest = Path(dest_zip_path)
        dest.parent.mkdir(parents=True, exist_ok=True)
        known_secrets = self._collect_known_secrets()
        files_map = (
            dict(bundle)
            if bundle is not None
            else self.preview_bundle(probe_ai_network=probe_ai_network)
        )
        self._verify_no_leaks(files_map, known_secrets)

        now_dt = self.diagnostic_center.clock.now_utc()
        zip_dt = (
            max(1980, now_dt.year),
            now_dt.month,
            now_dt.day,
            now_dt.hour,
            now_dt.minute,
            now_dt.second - (now_dt.second % 2),
        )

        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="wb",
                dir=dest.parent,
                prefix=".jarvis_diag.",
                suffix=".tmp",
                delete=False,
            ) as tmp_file:
                tmp_path = Path(tmp_file.name)
                with zipfile.ZipFile(
                    tmp_file, mode="w", compression=zipfile.ZIP_DEFLATED
                ) as zf:
                    for filename in sorted(files_map.keys()):
                        info = zipfile.ZipInfo(filename=filename, date_time=zip_dt)
                        info.compress_type = zipfile.ZIP_DEFLATED
                        info.external_attr = 0o600 << 16
                        zf.writestr(info, files_map[filename].encode("utf-8"))
                tmp_file.flush()
                os.fsync(tmp_file.fileno())
            restrict_path_to_current_user(tmp_path)
            os.replace(tmp_path, dest)
            tmp_path = None
        finally:
            if tmp_path is not None and tmp_path.exists():
                tmp_path.unlink(missing_ok=True)

        restrict_path_to_current_user(dest)
        return dest
