from __future__ import annotations

from collections.abc import Sequence
import copy
from dataclasses import dataclass
import json
import re
import sqlite3
from typing import Any

from jarvis.core.clock import Clock
from jarvis.core.errors import (
    DATABASE_LOCKED,
    JarvisError,
    PERSISTENCE_FAILED,
    VIRTUAL_RECIPIENT_UNRESOLVED,
)
from jarvis.core.text_utils import extract_jira_keys, new_id, preserve_zwnj
from jarvis.messaging.identities import VirtualIdentity, VirtualIdentityRegistry
from jarvis.security.prompt_defense import AttachmentVerdict, PromptDefense
from jarvis.storage.database import JarvisDatabase

_SEP_LINE_RE = re.compile(
    r"^\s*(?:-{3,}\s*(?:Original Message|پیام اصلی)\s*-{3,}|_{10,})\s*$",
    re.IGNORECASE,
)
_ON_WROTE_EN_RE = re.compile(r"^\s*On\s+.+\bwrote:\s*$", re.IGNORECASE)
_ON_WROTE_FA_RE = re.compile(r"^\s*در\s+تاریخ\s+.+نوشت:\s*$")
_FROM_EN_RE = re.compile(r"^\s*From:\s+\S", re.IGNORECASE)
_HEADER_CONT_EN_RE = re.compile(r"^\s*(?:Sent|Date|To|Subject|Cc):\s*", re.IGNORECASE)
_FROM_FA_RE = re.compile(r"^\s*(?:از|فرستنده)\s*:\s*\S")
_HEADER_CONT_FA_RE = re.compile(
    r"^\s*(?:ارسال[\s\u200c]*شده|تاریخ|به|گیرنده|موضوع|رونوشت)\s*:"
)
_QUOTE_PREFIX_RE = re.compile(r"^\s*>")


def split_instruction_and_quoted(raw_body: str) -> tuple[str, str]:
    """Separate newly written user instruction from Outlook EN/FA quoted/forwarded content.

    Strictly preserves Persian ZWNJ (U+200C) in both outputs.
    """
    if not raw_body:
        return "", ""
    normalized_lines = raw_body.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    split_idx: int | None = None

    for idx, line in enumerate(normalized_lines):
        if (
            _SEP_LINE_RE.match(line)
            or _ON_WROTE_EN_RE.match(line)
            or _ON_WROTE_FA_RE.match(line)
            or _QUOTE_PREFIX_RE.match(line)
        ):
            split_idx = idx
            break
        if _FROM_EN_RE.match(line):
            lookahead = normalized_lines[idx + 1 : idx + 4]
            if any(_HEADER_CONT_EN_RE.match(next_line) for next_line in lookahead):
                split_idx = idx
                break
        if _FROM_FA_RE.match(line):
            lookahead = normalized_lines[idx + 1 : idx + 4]
            if any(_HEADER_CONT_FA_RE.match(next_line) for next_line in lookahead):
                split_idx = idx
                break

    if split_idx is None:
        return preserve_zwnj(raw_body), ""

    instruction_raw = "\n".join(normalized_lines[:split_idx])
    quoted_raw = "\n".join(normalized_lines[split_idx:])
    return preserve_zwnj(instruction_raw), preserve_zwnj(quoted_raw)


@dataclass
class MixedRecipientDecision:
    blocked: bool
    virtual_recipients: list[str]
    real_recipients: list[str]
    sanitized_draft: dict[str, Any] | None
    requires_explicit_confirmation: bool
    message: str


@dataclass
class CaptureResult:
    status: str
    request_id: str
    message_id: str
    conversation_id: str
    user_instruction: str
    quoted_content: str
    jira_keys: list[str]
    attachment_verdicts: list[AttachmentVerdict]
    preserved_input: dict[str, Any] | None = None
    replayed: bool = False


def _dump_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _load_json_list(raw: str | None) -> list[Any]:
    if not raw:
        return []
    parsed = json.loads(raw)
    return list(parsed) if isinstance(parsed, list) else []


def _load_json_dict(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    parsed = json.loads(raw)
    return dict(parsed) if isinstance(parsed, dict) else {}


def _attach_preserved_input(err: JarvisError, snapshot: dict[str, Any]) -> JarvisError:
    copied = copy.deepcopy(snapshot)
    err.preserved_input = copied  # type: ignore[attr-defined]
    err.detail = {"preserved_input": copy.deepcopy(snapshot)}  # type: ignore[attr-defined]
    return err


class CaptureService:
    """Safely captures local messages without sending email or creating mailbox drafts."""

    def __init__(
        self,
        db: JarvisDatabase,
        identity_registry: VirtualIdentityRegistry,
        prompt_defense: PromptDefense,
        clock: Clock,
    ) -> None:
        self.db = db
        self.identity_registry = identity_registry
        self.prompt_defense = prompt_defense
        self.clock = clock

    def _resolve_target(self, target_identity: str) -> VirtualIdentity:
        resolved = self.identity_registry.resolve(target_identity)
        if resolved is None:
            raise JarvisError(
                component="messaging.capture",
                code=VIRTUAL_RECIPIENT_UNRESOLVED,
                technical_message=(
                    f"Target recipient {target_identity!r} is not an enabled virtual Jarvis identity."
                ),
                user_message="The selected Jarvis recipient address is not recognized or disabled.",
                likely_causes=["An unknown or disabled virtual identity address was provided."],
                suggested_actions=[
                    "Select a configured virtual identity such as jarvis@ai.invalid."
                ],
            )
        return resolved

    def _evaluate_attachments(
        self, attachments: Sequence[dict[str, Any]]
    ) -> tuple[list[dict[str, Any]], list[AttachmentVerdict]]:
        att_list = [dict(a) for a in attachments]
        verdicts = self.prompt_defense.block_executable_attachments(att_list)
        records: list[dict[str, Any]] = []
        for att, verdict in zip(att_list, verdicts):
            records.append(
                {
                    "filename": verdict.filename,
                    "size_bytes": int(att.get("size_bytes") or 0),
                    "content_type": str(
                        att.get("content_type") or "application/octet-stream"
                    ),
                    "local_path": str(att.get("local_path") or ""),
                    "sha256": str(att.get("sha256") or ""),
                    "allowed": verdict.allowed,
                    "reason": verdict.reason,
                }
            )
        return records, verdicts

    @staticmethod
    def _row_to_result(row: sqlite3.Row, *, replayed: bool = False) -> CaptureResult:
        jira_keys = [str(k) for k in _load_json_list(row["jira_keys_json"])]
        att_records = _load_json_list(row["attachments_json"])
        verdicts: list[AttachmentVerdict] = []
        for entry in att_records:
            if isinstance(entry, dict):
                verdicts.append(
                    AttachmentVerdict(
                        filename=str(entry.get("filename") or ""),
                        allowed=bool(entry.get("allowed", True)),
                        reason=str(entry.get("reason") or ""),
                    )
                )
        return CaptureResult(
            status=str(row["status"]),
            request_id=str(row["request_id"]),
            message_id=str(row["id"]),
            conversation_id=str(row["conversation_id"]),
            user_instruction=str(row["user_instruction"] or ""),
            quoted_content=str(row["quoted_content"] or ""),
            jira_keys=jira_keys,
            attachment_verdicts=verdicts,
            preserved_input=None,
            replayed=replayed,
        )

    def _raise_persistence_error(
        self, exc: BaseException, snapshot: dict[str, Any], action: str
    ) -> None:
        err = JarvisError(
            component="messaging.capture",
            code=PERSISTENCE_FAILED,
            technical_message=f"Failed to durably persist {action}: {exc}",
            user_message=(
                "Your message could not be saved locally and was NOT queued. "
                "Your draft input has been preserved so you can retry."
            ),
            likely_causes=[
                "Local SQLite database was locked, read-only, or out of disk space."
            ],
            suggested_actions=["Keep your draft open and retry after checking local storage."],
        )
        raise _attach_preserved_input(err, snapshot) from exc

    def capture_forward_to_jarvis(
        self,
        user_instruction: str,
        original_email: dict[str, Any] | None = None,
        attachments: Sequence[dict[str, Any]] = (),
        request_id: str | None = None,
        target_identity: str = "jarvis@ai.invalid",
        conversation_id: str | None = None,
    ) -> CaptureResult:
        """Durably capture a Forward-to-Jarvis message locally without Send or mailbox draft."""
        resolved_identity = self._resolve_target(target_identity)
        req_id = request_id or new_id("req")
        orig = dict(original_email) if original_email is not None else None
        preserved_input: dict[str, Any] = {
            "request_id": req_id,
            "conversation_id": conversation_id,
            "target_identity": target_identity,
            "user_instruction": user_instruction,
            "original_email": copy.deepcopy(orig),
            "attachments": [copy.deepcopy(dict(a)) for a in attachments],
        }

        if orig is not None:
            clean_instruction = preserve_zwnj(user_instruction or "")
            raw_quoted = str(orig.get("body_text") or orig.get("body") or "")
            quoted_content = preserve_zwnj(raw_quoted)
            subject = preserve_zwnj(str(orig.get("subject") or "Forward to Jarvis"))
            sender = str(orig.get("sender") or "")
            body_html = str(orig.get("body_html") or "")
            original_timestamp = str(
                orig.get("original_timestamp") or orig.get("timestamp") or ""
            )
            outlook_message_id = str(
                orig.get("outlook_message_id") or orig.get("message_id") or ""
            )
            external_conv_id = str(
                orig.get("external_conversation_id")
                or orig.get("conversation_id")
                or ""
            )
        else:
            clean_instruction, quoted_content = split_instruction_and_quoted(
                user_instruction or ""
            )
            subject = "Forward to Jarvis"
            sender = ""
            body_html = ""
            original_timestamp = ""
            outlook_message_id = ""
            external_conv_id = ""

        combined_body = (
            f"{clean_instruction}\n\n{quoted_content}".strip()
            if quoted_content
            else clean_instruction
        )
        jira_keys = extract_jira_keys(
            "\n".join([clean_instruction, subject, quoted_content])
        )
        att_records, verdicts = self._evaluate_attachments(attachments)

        msg_id = new_id("msg")
        conv_id = conversation_id or new_id("conv")
        now_iso = self.clock.iso_utc()
        metadata: dict[str, Any] = {
            "target_identity": resolved_identity.email,
            "target_role": resolved_identity.role,
            "capture_mode": "local_action",
            "smtp_sent": False,
            "mailbox_draft_created": False,
        }
        if orig is not None:
            metadata["original_email"] = {
                "subject": subject,
                "sender": sender,
                "sender_name": preserve_zwnj(str(orig.get("sender_name") or "")),
                "to": orig.get("to") or "",
                "outlook_message_id": outlook_message_id,
                "timestamp": original_timestamp,
                "received_at_utc": str(
                    orig.get("received_at_utc") or original_timestamp or ""
                ),
                "conversation_topic": preserve_zwnj(
                    str(orig.get("conversation_topic") or "")
                ),
                "conversation_index": str(orig.get("conversation_index") or ""),
                "internet_message_id": str(orig.get("internet_message_id") or ""),
                "external_conversation_id": external_conv_id,
                "body_text": quoted_content[:4000],
            }

        try:
            with self.db.transaction() as conn:
                existing = conn.execute(
                    "SELECT * FROM captured_messages WHERE request_id = ?",
                    (req_id,),
                ).fetchone()
                if existing is not None:
                    return self._row_to_result(existing, replayed=True)

                existing_conv = conn.execute(
                    "SELECT id, revision FROM conversations WHERE id = ?",
                    (conv_id,),
                ).fetchone()
                if existing_conv is None:
                    conn.execute(
                        """
                        INSERT INTO conversations (
                            id, subject, external_conversation_id, virtual_identity,
                            status, revision, created_at, updated_at, metadata_json
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            conv_id,
                            subject,
                            external_conv_id,
                            resolved_identity.email,
                            "open",
                            1,
                            now_iso,
                            now_iso,
                            _dump_json({"jira_keys": jira_keys}),
                        ),
                    )
                else:
                    conn.execute(
                        """
                        UPDATE conversations
                        SET revision = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (int(existing_conv["revision"]) + 1, now_iso, conv_id),
                    )

                conn.execute(
                    """
                    INSERT INTO captured_messages (
                        id, request_id, conversation_id, direction, sender,
                        recipients_json, subject, user_instruction, quoted_content,
                        body_text, body_html, original_timestamp, outlook_message_id,
                        jira_keys_json, attachments_json, status, created_at, metadata_json
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        msg_id,
                        req_id,
                        conv_id,
                        "forward_to_jarvis",
                        sender,
                        _dump_json([resolved_identity.email]),
                        subject,
                        clean_instruction,
                        quoted_content,
                        combined_body,
                        body_html,
                        original_timestamp,
                        outlook_message_id,
                        _dump_json(jira_keys),
                        _dump_json(att_records),
                        "queued",
                        now_iso,
                        _dump_json(metadata),
                    ),
                )
        except JarvisError as exc:
            if exc.code == DATABASE_LOCKED:
                self._raise_persistence_error(exc, preserved_input, "forward_to_jarvis")
            raise
        except Exception as exc:
            self._raise_persistence_error(exc, preserved_input, "forward_to_jarvis")

        return CaptureResult(
            status="queued",
            request_id=req_id,
            message_id=msg_id,
            conversation_id=conv_id,
            user_instruction=clean_instruction,
            quoted_content=quoted_content,
            jira_keys=jira_keys,
            attachment_verdicts=verdicts,
            preserved_input=None,
            replayed=False,
        )

    def capture_reply_to_jarvis(
        self,
        conversation_id: str,
        user_instruction: str,
        parent_message_id: str | None = None,
        request_id: str | None = None,
        target_identity: str | None = None,
    ) -> CaptureResult:
        """Durably capture a follow-up reply locally within an existing conversation."""
        req_id = request_id or new_id("req")
        clean_instruction = preserve_zwnj(user_instruction or "")
        preserved_input: dict[str, Any] = {
            "request_id": req_id,
            "conversation_id": conversation_id,
            "parent_message_id": parent_message_id,
            "target_identity": target_identity,
            "user_instruction": user_instruction,
        }
        jira_keys = extract_jira_keys(clean_instruction)
        msg_id = new_id("msg")
        now_iso = self.clock.iso_utc()

        if target_identity is not None:
            resolved_explicit = self._resolve_target(target_identity)
        else:
            resolved_explicit = None

        try:
            with self.db.transaction() as conn:
                existing = conn.execute(
                    "SELECT * FROM captured_messages WHERE request_id = ?",
                    (req_id,),
                ).fetchone()
                if existing is not None:
                    return self._row_to_result(existing, replayed=True)

                conv_row = conn.execute(
                    """
                    SELECT id, subject, virtual_identity, revision
                    FROM conversations
                    WHERE id = ? OR (external_conversation_id != '' AND external_conversation_id = ?)
                    ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, updated_at DESC
                    LIMIT 1
                    """,
                    (conversation_id, conversation_id, conversation_id),
                ).fetchone()
                if conv_row is None:
                    err = JarvisError(
                        component="messaging.capture",
                        code="CONVERSATION_NOT_FOUND",
                        technical_message=f"Conversation not found: {conversation_id}",
                        user_message="The target Jarvis conversation could not be found.",
                        likely_causes=["The conversation ID is invalid or was removed."],
                        suggested_actions=[
                            "Start a new Forward-to-Jarvis request or pick an existing thread."
                        ],
                    )
                    raise _attach_preserved_input(err, preserved_input)

                resolved_conv_id = str(conv_row["id"])
                resolved = resolved_explicit or self._resolve_target(
                    str(conv_row["virtual_identity"] or "jarvis@ai.invalid")
                )
                subject = str(conv_row["subject"] or "Reply to Jarvis")
                metadata: dict[str, Any] = {
                    "target_identity": resolved.email,
                    "target_role": resolved.role,
                    "parent_message_id": parent_message_id or "",
                    "capture_mode": "local_action",
                    "smtp_sent": False,
                    "mailbox_draft_created": False,
                }
                conn.execute(
                    """
                    UPDATE conversations
                    SET revision = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (int(conv_row["revision"]) + 1, now_iso, resolved_conv_id),
                )
                conn.execute(
                    """
                    INSERT INTO captured_messages (
                        id, request_id, conversation_id, direction, sender,
                        recipients_json, subject, user_instruction, quoted_content,
                        body_text, body_html, original_timestamp, outlook_message_id,
                        jira_keys_json, attachments_json, status, created_at, metadata_json
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        msg_id,
                        req_id,
                        resolved_conv_id,
                        "reply_to_jarvis",
                        "",
                        _dump_json([resolved.email]),
                        subject,
                        clean_instruction,
                        "",
                        clean_instruction,
                        "",
                        "",
                        parent_message_id or "",
                        _dump_json(jira_keys),
                        _dump_json([]),
                        "queued",
                        now_iso,
                        _dump_json(metadata),
                    ),
                )
        except JarvisError as exc:
            if exc.code == DATABASE_LOCKED:
                self._raise_persistence_error(exc, preserved_input, "reply_to_jarvis")
            raise
        except Exception as exc:
            self._raise_persistence_error(exc, preserved_input, "reply_to_jarvis")

        return CaptureResult(
            status="queued",
            request_id=req_id,
            message_id=msg_id,
            conversation_id=resolved_conv_id,
            user_instruction=clean_instruction,
            quoted_content="",
            jira_keys=jira_keys,
            attachment_verdicts=[],
            preserved_input=None,
            replayed=False,
        )

    def evaluate_mixed_recipients(
        self,
        recipients: Sequence[str],
        subject: str,
        body: str,
        cc: Sequence[str] = (),
        bcc: Sequence[str] = (),
    ) -> MixedRecipientDecision:
        """Block accidental SMTP sends mixing virtual Jarvis identities with real recipients."""
        virt_to, real_to = self.identity_registry.classify_recipients(recipients)
        virt_cc, real_cc = self.identity_registry.classify_recipients(cc)
        virt_bcc, real_bcc = self.identity_registry.classify_recipients(bcc)

        all_virtual: list[str] = []
        seen_virtual: set[str] = set()
        for ident in (*virt_to, *virt_cc, *virt_bcc):
            if ident.email not in seen_virtual:
                seen_virtual.add(ident.email)
                all_virtual.append(ident.email)

        all_real = [*real_to, *real_cc, *real_bcc]

        if all_virtual and all_real:
            sanitized_draft = {
                "to": real_to,
                "cc": real_cc,
                "bcc": real_bcc,
                "subject": subject,
                "body": body,
            }
            return MixedRecipientDecision(
                blocked=True,
                virtual_recipients=all_virtual,
                real_recipients=all_real,
                sanitized_draft=sanitized_draft,
                requires_explicit_confirmation=True,
                message=(
                    "Blocked send mixing virtual Jarvis recipient(s) with real email "
                    "recipient(s). Review the sanitized real-only draft before confirming."
                ),
            )

        if all_virtual:
            return MixedRecipientDecision(
                blocked=True,
                virtual_recipients=all_virtual,
                real_recipients=[],
                sanitized_draft=None,
                requires_explicit_confirmation=False,
                message=(
                    "Virtual Jarvis recipients must be captured locally and are never "
                    "sent over SMTP."
                ),
            )

        return MixedRecipientDecision(
            blocked=False,
            virtual_recipients=[],
            real_recipients=all_real,
            sanitized_draft=None,
            requires_explicit_confirmation=False,
            message="No virtual Jarvis recipients detected.",
        )

    def update_status(self, request_id: str, status: str) -> None:
        """Update durable capture status after pipeline processing."""
        with self.db.transaction() as conn:
            conn.execute(
                "UPDATE captured_messages SET status = ? WHERE request_id = ?",
                (status, request_id),
            )

    def get_captured_by_request_id(self, request_id: str) -> dict[str, Any] | None:
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM captured_messages WHERE request_id = ?",
                (request_id,),
            ).fetchone()
            if row is None:
                return None
            return {
                "id": str(row["id"]),
                "request_id": str(row["request_id"]),
                "conversation_id": str(row["conversation_id"]),
                "direction": str(row["direction"]),
                "sender": str(row["sender"] or ""),
                "recipients": _load_json_list(row["recipients_json"]),
                "subject": str(row["subject"] or ""),
                "user_instruction": str(row["user_instruction"] or ""),
                "quoted_content": str(row["quoted_content"] or ""),
                "body_text": str(row["body_text"] or ""),
                "original_timestamp": str(row["original_timestamp"] or ""),
                "outlook_message_id": str(row["outlook_message_id"] or ""),
                "jira_keys": _load_json_list(row["jira_keys_json"]),
                "attachments": _load_json_list(row["attachments_json"]),
                "status": str(row["status"]),
                "created_at": str(row["created_at"]),
                "metadata": _load_json_dict(row["metadata_json"]),
            }
