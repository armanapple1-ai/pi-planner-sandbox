from __future__ import annotations

from collections.abc import Callable, Sequence
from html import escape
import json
import logging
import re
import sqlite3
from typing import Any

from jarvis.core.clock import Clock
from jarvis.core.models import AssistantMessage, AttachmentMeta
from jarvis.core.text_utils import detect_text_direction, new_id, preserve_zwnj
from jarvis.security.prompt_defense import PromptDefense
from jarvis.storage.database import JarvisDatabase

logger = logging.getLogger(__name__)
_PROMPT_DEFENSE = PromptDefense()

_LATIN_CODE_RE = re.compile(
    r"\b(?:[A-Z][A-Z0-9_]{1,15}-\d+|(?:rem|obj|mem|msg|apr|ntf|conv|req)_[A-Za-z0-9_]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b"
)
_QUERY_TOKEN_RE = re.compile(
    r"[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*|[\u0600-\u06FF\u200c]+"
)


def _dump_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _load_json_list(raw: str | None) -> list[Any]:
    if not raw:
        return []
    parsed = json.loads(raw)
    return list(parsed) if isinstance(parsed, list) else []


def _isolate_latin_codes_html(text: str) -> str:
    parts: list[str] = []
    pos = 0
    for match in _LATIN_CODE_RE.finditer(text):
        parts.append(escape(text[pos : match.start()]))
        code = escape(match.group(0))
        parts.append(f'<bdi dir="ltr">{code}</bdi>')
        pos = match.end()
    parts.append(escape(text[pos:]))
    return "".join(parts)


def render_safe_assistant_html(body_text: str) -> str:
    """Render safe escaped HTML with whole-block bidi direction and LTR code isolation."""
    cleaned = preserve_zwnj(body_text or "")
    if not cleaned:
        return ""
    blocks = re.split(r"\n{2,}", cleaned)
    html_parts: list[str] = []
    for block in blocks:
        if not block.strip():
            continue
        direction = detect_text_direction(block)
        lines = block.split("\n")
        if direction == "rtl":
            rendered_lines = [_isolate_latin_codes_html(line) for line in lines]
            inner = "<br/>".join(rendered_lines)
            html_parts.append(
                '<p dir="rtl" lang="fa" '
                'style="font-family: \'Planner Persian\', Tahoma, sans-serif; line-height: 1.8;">'
                f"{inner}</p>"
            )
        else:
            rendered_lines = [escape(line) for line in lines]
            inner = "<br/>".join(rendered_lines)
            html_parts.append(f'<p dir="ltr" lang="en">{inner}</p>')
    return "\n".join(html_parts)


def format_threaded_reply_body(
    nudge_text: str,
    last_email: dict[str, Any],
    language: str = "en",
) -> tuple[str, str]:
    """Compose a threaded reply (plain_text, html) with Jarvis nudge above and quoted last email below."""
    clean_nudge = preserve_zwnj(nudge_text or "").strip()
    email_data = dict(last_email or {})

    raw_sender_name = _PROMPT_DEFENSE.sanitize_untrusted_text(
        str(email_data.get("sender_name") or "")
    ).strip()
    raw_sender_addr = _PROMPT_DEFENSE.sanitize_untrusted_text(
        str(email_data.get("sender") or "")
    ).strip()
    if raw_sender_name and raw_sender_addr and raw_sender_name.lower() != raw_sender_addr.lower():
        from_line = f"{raw_sender_name} <{raw_sender_addr}>"
    else:
        from_line = raw_sender_addr or raw_sender_name or "Unknown"

    raw_to = email_data.get("to") or ""
    if isinstance(raw_to, (list, tuple)):
        to_str = ", ".join(str(x).strip() for x in raw_to if str(x).strip())
    else:
        to_str = str(raw_to).strip()
    to_line = _PROMPT_DEFENSE.sanitize_untrusted_text(to_str) or "Me"

    sent_line = _PROMPT_DEFENSE.sanitize_untrusted_text(
        str(
            email_data.get("received_at_utc")
            or email_data.get("sent_at_utc")
            or email_data.get("original_timestamp")
            or email_data.get("timestamp")
            or ""
        )
    ).strip()
    orig_subject = preserve_zwnj(
        _PROMPT_DEFENSE.sanitize_untrusted_text(str(email_data.get("subject") or ""))
    ).strip()
    orig_body = preserve_zwnj(
        _PROMPT_DEFENSE.sanitize_untrusted_text(
            str(email_data.get("body_text") or email_data.get("body") or "")
        )
    ).strip()

    lang_norm = (language or "").strip().lower()
    if lang_norm not in ("en", "fa"):
        lang_norm = (
            "fa"
            if detect_text_direction(f"{clean_nudge}\n{orig_subject}\n{orig_body}") == "rtl"
            else "en"
        )
    is_fa = lang_norm == "fa"

    if is_fa:
        divider = "-----پیام اصلی-----"
        hdr_lines = [
            f"فرستنده: {from_line}",
            f"ارسال‌شده: {sent_line}" if sent_line else "",
            f"گیرنده: {to_line}",
            f"موضوع: {orig_subject}" if orig_subject else "",
        ]
    else:
        divider = "-----Original Message-----"
        hdr_lines = [
            f"From: {from_line}",
            f"Sent: {sent_line}" if sent_line else "",
            f"To: {to_line}",
            f"Subject: {orig_subject}" if orig_subject else "",
        ]
    hdr_block = "\n".join(line for line in hdr_lines if line)
    quoted_section = "\n".join(part for part in (divider, hdr_block, "", orig_body) if part is not None).strip()
    plain_text = preserve_zwnj(
        f"{clean_nudge}\n\n{quoted_section}".strip() if clean_nudge else quoted_section
    )

    nudge_html = render_safe_assistant_html(clean_nudge)
    quoted_body_html = render_safe_assistant_html(orig_body)
    if is_fa:
        hdr_html_lines = [_isolate_latin_codes_html(line) for line in hdr_lines if line]
        hdr_html = (
            '<div dir="rtl" lang="fa" '
            'style="font-family: \'Planner Persian\', Tahoma, sans-serif; line-height: 1.8; '
            'color: #4b5563; font-size: 0.92em; margin-bottom: 8px;">'
            f"<strong>{escape(divider)}</strong><br/>"
            + "<br/>".join(hdr_html_lines)
            + "</div>"
        )
        quote_wrap = (
            '<blockquote dir="rtl" lang="fa" '
            'style="margin: 8px 0 0 0; padding: 0 12px 0 0; border-right: 3px solid #cbd5e1; color: #374151;">'
            f"{hdr_html}{quoted_body_html}"
            "</blockquote>"
        )
    else:
        hdr_html_lines = [escape(line) for line in hdr_lines if line]
        hdr_html = (
            '<div dir="ltr" lang="en" '
            'style="color: #4b5563; font-size: 0.92em; margin-bottom: 8px;">'
            f"<strong>{escape(divider)}</strong><br/>"
            + "<br/>".join(hdr_html_lines)
            + "</div>"
        )
        quote_wrap = (
            '<blockquote dir="ltr" lang="en" '
            'style="margin: 8px 0 0 0; padding: 0 0 0 12px; border-left: 3px solid #cbd5e1; color: #374151;">'
            f"{hdr_html}{quoted_body_html}"
            "</blockquote>"
        )

    body_html = (
        '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>'
        f"{nudge_html}"
        '<hr style="border:none;border-top:1px solid #d0d7de;margin:16px 0;"/>'
        f"{quote_wrap}"
        "</body></html>"
    )
    return plain_text, body_html


def _normalize_attachments(attachments: Sequence[Any]) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for att in attachments:
        if isinstance(att, AttachmentMeta):
            result.append(att.to_dict())
        elif isinstance(att, dict):
            result.append(
                {
                    "filename": str(att.get("filename") or att.get("name") or ""),
                    "size_bytes": int(att.get("size_bytes") or 0),
                    "content_type": str(
                        att.get("content_type") or "application/octet-stream"
                    ),
                    "local_path": str(att.get("local_path") or ""),
                    "sha256": str(att.get("sha256") or ""),
                }
            )
    return result


def _row_to_message(row: sqlite3.Row) -> AssistantMessage:
    raw_links = _load_json_list(row["record_links_json"])
    raw_atts = _load_json_list(row["attachments_json"])
    atts = [
        AttachmentMeta(
            filename=str(a.get("filename") or ""),
            size_bytes=int(a.get("size_bytes") or 0),
            content_type=str(a.get("content_type") or "application/octet-stream"),
            local_path=str(a.get("local_path") or ""),
            sha256=str(a.get("sha256") or ""),
        )
        for a in raw_atts
        if isinstance(a, dict)
    ]
    return AssistantMessage(
        id=str(row["id"]),
        conversation_id=str(row["conversation_id"]),
        display_name=str(row["display_name"]),
        sender_address=str(row["sender_address"]),
        subject=str(row["subject"]),
        body_text=str(row["body_text"]),
        request_id=str(row["request_id"] or ""),
        body_html=str(row["body_html"] or ""),
        unread=bool(row["unread"]),
        provisional=bool(row["provisional"]),
        source_message_id=str(row["source_message_id"] or ""),
        record_links=[dict(item) for item in raw_links if isinstance(item, dict)],
        attachments=atts,
        created_at=str(row["created_at"]),
    )


def _escape_like(text: str) -> str:
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


class LocalAssistantInbox:
    """Local-only incoming assistant inbox synced atomically with messages_fts."""

    def __init__(
        self,
        db: JarvisDatabase,
        clock: Clock,
        delivery_hook: Callable[[AssistantMessage, dict[str, Any]], None] | None = None,
    ) -> None:
        self.db = db
        self.clock = clock
        self._delivery_hook = delivery_hook

    def set_delivery_hook(
        self, hook: Callable[[AssistantMessage, dict[str, Any]], None] | None
    ) -> None:
        self._delivery_hook = hook

    def _invoke_delivery_hook(
        self, msg: AssistantMessage, thread_meta: dict[str, Any] | None
    ) -> None:
        if self._delivery_hook is None:
            return
        try:
            self._delivery_hook(msg, dict(thread_meta or {}))
        except Exception as exc:
            logger.warning("Assistant inbox delivery hook failed safely: %s", exc)

    def deliver_message(
        self,
        conversation_id: str,
        subject: str,
        body_text: str,
        display_name: str = "Jarvis",
        sender_address: str = "jarvis@ai.invalid",
        request_id: str | None = None,
        body_html: str | None = None,
        source_message_id: str | None = None,
        record_links: Sequence[dict[str, Any]] = (),
        attachments: Sequence[Any] = (),
        provisional: bool = False,
        thread_meta: dict[str, Any] | None = None,
    ) -> AssistantMessage:
        """Deliver a local-only assistant message; enforces one final reply per request_id."""
        clean_subject = preserve_zwnj(subject or "")
        clean_body = preserve_zwnj(body_text or "")
        final_html = (
            body_html if body_html is not None else render_safe_assistant_html(clean_body)
        )
        req_id = request_id or ""
        links_list = [dict(item) for item in record_links]
        att_list = _normalize_attachments(attachments)
        prov_int = 1 if provisional else 0
        now_iso = self.clock.iso_utc()
        delivered: AssistantMessage | None = None
        should_notify_hook = False

        with self.db.transaction() as conn:
            if req_id:
                existing = conn.execute(
                    """
                    SELECT * FROM assistant_messages
                    WHERE conversation_id = ? AND request_id = ?
                    ORDER BY provisional ASC, created_at ASC, rowid ASC
                    LIMIT 1
                    """,
                    (conversation_id, req_id),
                ).fetchone()
                if existing is not None:
                    if not bool(existing["provisional"]):
                        return _row_to_message(existing)
                    msg_id = str(existing["id"])
                    conn.execute(
                        """
                        UPDATE assistant_messages
                        SET display_name = ?,
                            sender_address = ?,
                            subject = ?,
                            body_text = ?,
                            body_html = ?,
                            unread = 1,
                            provisional = ?,
                            source_message_id = ?,
                            record_links_json = ?,
                            attachments_json = ?
                        WHERE id = ?
                        """,
                        (
                            display_name,
                            sender_address,
                            clean_subject,
                            clean_body,
                            final_html,
                            prov_int,
                            source_message_id or "",
                            _dump_json(links_list),
                            _dump_json(att_list),
                            msg_id,
                        ),
                    )
                    conn.execute(
                        "DELETE FROM messages_fts WHERE message_id = ?",
                        (msg_id,),
                    )
                    conn.execute(
                        """
                        INSERT INTO messages_fts (message_id, subject, body_text)
                        VALUES (?, ?, ?)
                        """,
                        (msg_id, clean_subject, clean_body),
                    )
                    updated = conn.execute(
                        "SELECT * FROM assistant_messages WHERE id = ?",
                        (msg_id,),
                    ).fetchone()
                    assert updated is not None
                    delivered = _row_to_message(updated)
                    should_notify_hook = not provisional

            if delivered is None:
                msg_id = new_id("amsg")
                conn.execute(
                    """
                    INSERT INTO assistant_messages (
                        id, conversation_id, request_id, display_name, sender_address,
                        subject, body_text, body_html, unread, provisional,
                        source_message_id, record_links_json, attachments_json, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        msg_id,
                        conversation_id,
                        req_id,
                        display_name,
                        sender_address,
                        clean_subject,
                        clean_body,
                        final_html,
                        1,
                        prov_int,
                        source_message_id or "",
                        _dump_json(links_list),
                        _dump_json(att_list),
                        now_iso,
                    ),
                )
                conn.execute(
                    """
                    INSERT INTO messages_fts (message_id, subject, body_text)
                    VALUES (?, ?, ?)
                    """,
                    (msg_id, clean_subject, clean_body),
                )
                inserted = conn.execute(
                    "SELECT * FROM assistant_messages WHERE id = ?",
                    (msg_id,),
                ).fetchone()
                assert inserted is not None
                delivered = _row_to_message(inserted)
                should_notify_hook = not provisional

        assert delivered is not None
        if should_notify_hook:
            self._invoke_delivery_hook(delivered, thread_meta)
        return delivered

    def get_message(self, message_id: str) -> AssistantMessage | None:
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM assistant_messages WHERE id = ?",
                (message_id,),
            ).fetchone()
            return _row_to_message(row) if row is not None else None

    def get_final_by_request_id(
        self, request_id: str, conversation_id: str | None = None
    ) -> AssistantMessage | None:
        if not request_id:
            return None
        with self.db.transaction() as conn:
            if conversation_id is not None:
                row = conn.execute(
                    """
                    SELECT * FROM assistant_messages
                    WHERE conversation_id = ? AND request_id = ? AND provisional = 0
                    ORDER BY created_at ASC, rowid ASC
                    LIMIT 1
                    """,
                    (conversation_id, request_id),
                ).fetchone()
            else:
                row = conn.execute(
                    """
                    SELECT * FROM assistant_messages
                    WHERE request_id = ? AND provisional = 0
                    ORDER BY created_at ASC, rowid ASC
                    LIMIT 1
                    """,
                    (request_id,),
                ).fetchone()
            return _row_to_message(row) if row is not None else None

    def list_messages(
        self,
        conversation_id: str | None = None,
        unread_only: bool = False,
        limit: int = 100,
    ) -> list[AssistantMessage]:
        if limit <= 0:
            return []
        clauses: list[str] = []
        params: list[Any] = []
        if conversation_id is not None:
            clauses.append("conversation_id = ?")
            params.append(conversation_id)
        if unread_only:
            clauses.append("unread = 1")
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(int(limit))
        with self.db.transaction() as conn:
            rows = conn.execute(
                f"""
                SELECT * FROM assistant_messages
                {where_sql}
                ORDER BY created_at ASC, rowid ASC
                LIMIT ?
                """,
                tuple(params),
            ).fetchall()
            return [_row_to_message(row) for row in rows]

    def mark_read(self, message_id: str, read: bool = True) -> bool:
        with self.db.transaction() as conn:
            cursor = conn.execute(
                "UPDATE assistant_messages SET unread = ? WHERE id = ?",
                (0 if read else 1, message_id),
            )
            return cursor.rowcount > 0

    def search_messages(self, query: str, limit: int = 20) -> list[AssistantMessage]:
        if limit <= 0:
            return []
        cleaned = preserve_zwnj(query or "")
        tokens = _QUERY_TOKEN_RE.findall(cleaned)
        if not tokens:
            return []
        quoted = [f'"{tok.replace(chr(34), chr(34) * 2)}"' for tok in tokens]
        match_expr = " OR ".join(quoted)

        with self.db.transaction() as conn:
            rows = conn.execute(
                """
                SELECT m.*, bm25(messages_fts, 0.0, 2.0, 1.0) AS rank
                FROM messages_fts
                JOIN assistant_messages m ON m.id = messages_fts.message_id
                WHERE messages_fts MATCH ?
                ORDER BY rank ASC, m.created_at DESC
                LIMIT ?
                """,
                (match_expr, int(limit)),
            ).fetchall()
            if rows:
                return [_row_to_message(row) for row in rows]

            non_trivial = [t for t in tokens if len(t) >= 2]
            if not non_trivial:
                return []
            like_clauses = [
                "(subject LIKE ? ESCAPE '\\' OR body_text LIKE ? ESCAPE '\\')"
                for _ in non_trivial
            ]
            like_params: list[Any] = []
            for tok in non_trivial:
                esc = f"%{_escape_like(tok)}%"
                like_params.extend([esc, esc])
            like_params.append(int(limit))
            fallback_rows = conn.execute(
                f"""
                SELECT * FROM assistant_messages
                WHERE {' OR '.join(like_clauses)}
                ORDER BY created_at DESC, rowid DESC
                LIMIT ?
                """,
                tuple(like_params),
            ).fetchall()
            return [_row_to_message(row) for row in fallback_rows]
