from __future__ import annotations

from datetime import datetime, timezone
from email.utils import format_datetime
from pathlib import Path
import re
import secrets
import struct
from typing import Any
import uuid

import pythoncom
from win32com import storagecon

from jarvis.core.text_utils import normalize_conversation_topic, preserve_zwnj
from jarvis.messaging.inbox import render_safe_assistant_html

_FILETIME_EPOCH = datetime(1601, 1, 1, 0, 0, 0, tzinfo=timezone.utc)
_TICKS_PER_SECOND = 10_000_000

_PROP_FLAG_READABLE_WRITABLE = 0x00000006
_PT_LONG = 0x0003
_PT_BOOLEAN = 0x000B
_PT_UNICODE = 0x001F
_PT_SYSTIME = 0x0040
_PT_BINARY = 0x0102

_STGM_CREATE_RW = (
    storagecon.STGM_READWRITE | storagecon.STGM_SHARE_EXCLUSIVE | storagecon.STGM_CREATE
)
_STGM_READ_EXCL = storagecon.STGM_READ | storagecon.STGM_SHARE_EXCLUSIVE


def datetime_to_filetime(dt: datetime) -> int:
    """Convert a UTC (or naive treated as UTC) datetime to 64-bit Windows FILETIME."""
    utc_dt = (
        dt.replace(tzinfo=timezone.utc)
        if dt.tzinfo is None
        else dt.astimezone(timezone.utc)
    )
    delta = utc_dt - _FILETIME_EPOCH
    ticks = (delta.days * 86_400 + delta.seconds) * _TICKS_PER_SECOND + (
        delta.microseconds * 10
    )
    return max(0, int(ticks))


def _coerce_index_bytes(parent_index: bytes | str | None) -> bytes:
    if parent_index is None:
        return b""
    if isinstance(parent_index, (bytes, bytearray, memoryview)):
        return bytes(parent_index)
    raw = str(parent_index).strip()
    if not raw:
        return b""
    if raw.lower().startswith("0x"):
        raw = raw[2:]
    raw = re.sub(r"[\s:-]+", "", raw)
    if len(raw) % 2 != 0:
        return b""
    try:
        return bytes.fromhex(raw)
    except ValueError:
        return b""


def _reconstruct_parent_filetime(parent_bytes: bytes) -> int:
    """Reconstruct the timestamp of the last entry in an MS-OXOMSG ConversationIndex."""
    base_ft = int.from_bytes(parent_bytes[1:6], "big") << 24
    offset = 22
    while offset + 5 <= len(parent_bytes):
        block = int.from_bytes(parent_bytes[offset : offset + 5], "big")
        delta_code = (block >> 39) & 0x1
        time_delta = (block >> 8) & 0x7FFFFFFF
        shift = 23 if delta_code else 18
        base_ft += time_delta << shift
        offset += 5
    return base_ft


def build_child_conversation_index(
    parent_index: bytes | str | None,
    now_utc: datetime,
) -> bytes:
    """Build MS-OXOMSG 2.2.1.3 root (22B) or child (+5B) PR_CONVERSATION_INDEX."""
    utc_dt = (
        now_utc.replace(tzinfo=timezone.utc)
        if now_utc.tzinfo is None
        else now_utc.astimezone(timezone.utc)
    )
    now_ft = datetime_to_filetime(utc_dt)
    parent_bytes = _coerce_index_bytes(parent_index)

    if len(parent_bytes) >= 22:
        parent_ft = _reconstruct_parent_filetime(parent_bytes)
        delta_ft = max(1 << 18, now_ft - parent_ft)
        if (delta_ft >> 18) < 0x80000000:
            delta_code = 0
            time_delta = (delta_ft >> 18) & 0x7FFFFFFF
        else:
            delta_code = 1
            time_delta = (delta_ft >> 23) & 0x7FFFFFFF
        rand_nibble = secrets.randbelow(16)
        seq = ((len(parent_bytes) - 22) // 5) & 0x0F
        child_val = (
            ((delta_code & 0x1) << 39)
            | ((time_delta & 0x7FFFFFFF) << 8)
            | ((rand_nibble & 0xF) << 4)
            | (seq & 0xF)
        )
        return parent_bytes + child_val.to_bytes(5, "big")

    high_5_bytes = ((now_ft >> 24) & 0xFFFFFFFFFF).to_bytes(5, "big")
    return b"\x01" + high_5_bytes + uuid.uuid4().bytes


def _pack_fixed_prop(prop_tag: int, value: int) -> bytes:
    prop_type = prop_tag & 0xFFFF
    if prop_type == _PT_SYSTIME:
        return struct.pack("<IIQ", prop_tag, _PROP_FLAG_READABLE_WRITABLE, value & 0xFFFFFFFFFFFFFFFF)
    if prop_type == _PT_BOOLEAN:
        return struct.pack("<IIQ", prop_tag, _PROP_FLAG_READABLE_WRITABLE, 1 if value else 0)
    return struct.pack("<III4x", prop_tag, _PROP_FLAG_READABLE_WRITABLE, value & 0xFFFFFFFF)


def _pack_var_prop(prop_tag: int, byte_len: int) -> bytes:
    prop_type = prop_tag & 0xFFFF
    size = (byte_len + 2) if prop_type == _PT_UNICODE else byte_len
    return struct.pack("<IIII", prop_tag, _PROP_FLAG_READABLE_WRITABLE, size, 0)


def _write_stream(stg: Any, name: str, data: bytes) -> None:
    stm = stg.CreateStream(name, _STGM_CREATE_RW, 0, 0)
    try:
        if data:
            stm.Write(data)
        stm.Commit(0)
    finally:
        stm = None


def _default_html_from_text(body_text: str) -> str:
    rendered = render_safe_assistant_html(body_text)
    return f"<!DOCTYPE html><html><head><meta charset=\"utf-8\"></head><body>{rendered}</body></html>"


def build_received_email_msg(
    dest_path: Path,
    *,
    subject: str,
    body_text: str,
    body_html: str | None = None,
    sender_name: str = "Jarvis",
    sender_email: str = "jarvis@ai.invalid",
    recipient_name: str = "Me",
    recipient_email: str = "me@local.invalid",
    received_utc: datetime | None = None,
    unread: bool = True,
    importance: int = 1,
    conversation_id: str = "",
    conversation_topic: str | None = None,
    parent_conversation_index: bytes | str | None = None,
    in_reply_to: str = "",
    references: str = "",
    message_id: str = "",
) -> dict[str, Any]:
    """Write a spec-compliant received IPM.Note .msg OLE2 compound file via pywin32."""
    dest = Path(dest_path)
    dest.parent.mkdir(parents=True, exist_ok=True)

    rx_dt = (
        received_utc.replace(tzinfo=timezone.utc)
        if isinstance(received_utc, datetime) and received_utc.tzinfo is None
        else (
            received_utc.astimezone(timezone.utc)
            if isinstance(received_utc, datetime)
            else datetime.now(timezone.utc)
        )
    )
    ft = datetime_to_filetime(rx_dt)

    clean_subject = preserve_zwnj(subject or "")
    clean_body = preserve_zwnj(body_text or "")
    clean_topic = preserve_zwnj(
        conversation_topic if conversation_topic is not None else normalize_conversation_topic(clean_subject)
    )
    clean_sender_name = preserve_zwnj(sender_name or "Jarvis")
    clean_sender_email = str(sender_email or "jarvis@ai.invalid").strip()
    clean_recip_name = preserve_zwnj(recipient_name or "Me")
    clean_recip_email = str(recipient_email or "me@local.invalid").strip()
    display_to = clean_recip_name or clean_recip_email

    conv_index_bytes = build_child_conversation_index(parent_conversation_index, rx_dt)
    inet_msg_id = str(message_id or "").strip() or f"<jarvis-{uuid.uuid4().hex}@ai.invalid>"
    clean_in_reply_to = str(in_reply_to or "").strip()
    clean_references = str(references or "").strip()

    final_html = body_html if body_html is not None else _default_html_from_text(clean_body)
    html_bytes = final_html.encode("utf-8")

    # Build RFC 2822 transport headers reflecting local assistant metadata (no SMTP sent)
    def _hdr_clean(v: str) -> str:
        return re.sub(r"[\r\n]+", " ", str(v or "")).strip()

    header_lines = [
        f"From: {_hdr_clean(clean_sender_name)} <{_hdr_clean(clean_sender_email)}>",
        f"To: {_hdr_clean(clean_recip_name)} <{_hdr_clean(clean_recip_email)}>",
        f"Subject: {_hdr_clean(clean_subject)}",
        f"Date: {_hdr_clean(format_datetime(rx_dt))}",
        f"Message-ID: {_hdr_clean(inet_msg_id)}",
    ]
    if clean_in_reply_to:
        header_lines.append(f"In-Reply-To: {_hdr_clean(clean_in_reply_to)}")
    if clean_references:
        header_lines.append(f"References: {_hdr_clean(clean_references)}")
    header_lines.extend(
        [
            "MIME-Version: 1.0",
            'Content-Type: text/html; charset="utf-8"',
            "X-Jarvis-Local-Assistant: true",
            f"X-Jarvis-Conversation-Id: {_hdr_clean(conversation_id)}",
        ]
    )
    transport_headers = "\r\n".join(header_lines) + "\r\n"

    # PR_MESSAGE_FLAGS: 0x00000000 = unread received, 0x00000001 = read received (NEVER MSGFLAG_UNSENT 0x08)
    msg_flags = 0x00000000 if unread else 0x00000001
    clamped_importance = max(0, min(2, int(importance)))

    fixed_props: list[tuple[int, int]] = [
        (0x0E070003, msg_flags),          # PR_MESSAGE_FLAGS
        (0x0E060040, ft),                 # PR_MESSAGE_DELIVERY_TIME
        (0x00390040, ft),                 # PR_CLIENT_SUBMIT_TIME
        (0x30070040, ft),                 # PR_CREATION_TIME
        (0x30080040, ft),                 # PR_LAST_MODIFICATION_TIME
        (0x00170003, clamped_importance), # PR_IMPORTANCE
        (0x340D0003, 0x00040000),         # PR_STORE_SUPPORT_MASK (STORE_UNICODE_OK)
        (0x3FDE0003, 65001),              # PR_INTERNET_CPID
        (0x3FFD0003, 65001),              # PR_MESSAGE_CODEPAGE
    ]

    var_streams: list[tuple[int, bytes]] = [
        (0x001A001F, "IPM.Note".encode("utf-16-le")),                   # PR_MESSAGE_CLASS_W
        (0x0037001F, clean_subject.encode("utf-16-le")),                # PR_SUBJECT_W
        (0x0070001F, clean_topic.encode("utf-16-le")),                  # PR_CONVERSATION_TOPIC_W
        (0x00710102, conv_index_bytes),                                 # PR_CONVERSATION_INDEX
        (0x0C1A001F, clean_sender_name.encode("utf-16-le")),            # PR_SENDER_NAME_W
        (0x0C1E001F, "SMTP".encode("utf-16-le")),                       # PR_SENDER_ADDRTYPE_W
        (0x0C1F001F, clean_sender_email.encode("utf-16-le")),           # PR_SENDER_EMAIL_ADDRESS_W
        (0x0042001F, clean_sender_name.encode("utf-16-le")),            # PR_SENT_REPRESENTING_NAME_W
        (0x0064001F, "SMTP".encode("utf-16-le")),                       # PR_SENT_REPRESENTING_ADDRTYPE_W
        (0x0065001F, clean_sender_email.encode("utf-16-le")),           # PR_SENT_REPRESENTING_EMAIL_ADDRESS_W
        (0x0076001F, clean_recip_name.encode("utf-16-le")),             # PR_RECEIVED_BY_NAME_W
        (0x0077001F, "SMTP".encode("utf-16-le")),                       # PR_RECEIVED_BY_ADDRTYPE_W
        (0x0078001F, clean_recip_email.encode("utf-16-le")),            # PR_RECEIVED_BY_EMAIL_ADDRESS_W
        (0x0E04001F, display_to.encode("utf-16-le")),                   # PR_DISPLAY_TO_W
        (0x1000001F, clean_body.encode("utf-16-le")),                   # PR_BODY_W
        (0x10130102, html_bytes),                                       # PR_HTML
        (0x1035001F, inet_msg_id.encode("utf-16-le")),                  # PR_INTERNET_MESSAGE_ID_W
        (0x007D001F, transport_headers.encode("utf-16-le")),            # PR_TRANSPORT_MESSAGE_HEADERS_W
    ]
    if clean_in_reply_to:
        var_streams.append((0x1042001F, clean_in_reply_to.encode("utf-16-le")))  # PR_IN_REPLY_TO_ID_W
    if clean_references:
        var_streams.append((0x1039001F, clean_references.encode("utf-16-le")))   # PR_INTERNET_REFERENCES_W

    root_header = struct.pack(
        "<8sIIII8s",
        b"\x00" * 8,
        1,  # next_recip
        0,  # next_attach
        1,  # recip_count
        0,  # attach_count
        b"\x00" * 8,
    )
    root_props_blob = bytearray(root_header)
    for tag, val in fixed_props:
        root_props_blob.extend(_pack_fixed_prop(tag, val))
    for tag, raw_bytes in var_streams:
        root_props_blob.extend(_pack_var_prop(tag, len(raw_bytes)))

    recip_fixed: list[tuple[int, int]] = [
        (0x30000003, 0),  # PR_ROWID
        (0x0C150003, 1),  # PR_RECIPIENT_TYPE (MAPI_TO)
        (0x0FFE0003, 6),  # PR_OBJECT_TYPE (MAPI_MAILUSER)
    ]
    recip_vars: list[tuple[int, bytes]] = [
        (0x3001001F, clean_recip_name.encode("utf-16-le")),
        (0x3002001F, "SMTP".encode("utf-16-le")),
        (0x3003001F, clean_recip_email.encode("utf-16-le")),
        (0x39FE001F, clean_recip_email.encode("utf-16-le")),
    ]
    recip_props_blob = bytearray(b"\x00" * 8)
    for tag, val in recip_fixed:
        recip_props_blob.extend(_pack_fixed_prop(tag, val))
    for tag, raw_bytes in recip_vars:
        recip_props_blob.extend(_pack_var_prop(tag, len(raw_bytes)))

    stg = pythoncom.StgCreateDocfile(str(dest), _STGM_CREATE_RW, 0)
    try:
        _write_stream(stg, "__properties_version1.0", bytes(root_props_blob))
        for tag, raw_bytes in var_streams:
            _write_stream(stg, f"__substg1.0_{tag:08X}", raw_bytes)

        recip_stg = stg.CreateStorage("__recip_version1.0_#00000000", _STGM_CREATE_RW, 0, 0)
        try:
            _write_stream(recip_stg, "__properties_version1.0", bytes(recip_props_blob))
            for tag, raw_bytes in recip_vars:
                _write_stream(recip_stg, f"__substg1.0_{tag:08X}", raw_bytes)
            recip_stg.Commit(0)
        finally:
            recip_stg = None

        nameid_stg = stg.CreateStorage("__nameid_version1.0", _STGM_CREATE_RW, 0, 0)
        try:
            for nm_stream in (
                "__substg1.0_00020102",
                "__substg1.0_00030102",
                "__substg1.0_00040102",
            ):
                _write_stream(nameid_stg, nm_stream, b"")
            nameid_stg.Commit(0)
        finally:
            nameid_stg = None

        stg.Commit(storagecon.STGC_DEFAULT)
    finally:
        stg = None

    return {
        "path": str(dest),
        "message_class": "IPM.Note",
        "message_flags": msg_flags,
        "unread": bool(unread),
        "subject": clean_subject,
        "conversation_topic": clean_topic,
        "conversation_index": conv_index_bytes,
        "conversation_index_hex": conv_index_bytes.hex(),
        "internet_message_id": inet_msg_id,
        "in_reply_to": clean_in_reply_to,
        "references": clean_references,
        "sender_name": clean_sender_name,
        "sender_email": clean_sender_email,
        "recipient_name": clean_recip_name,
        "recipient_email": clean_recip_email,
        "received_at_utc": rx_dt.isoformat(),
    }


def _read_stream_all(stg: Any, name: str) -> bytes:
    stm = stg.OpenStream(name, None, _STGM_READ_EXCL, 0)
    try:
        stat = stm.Stat(0)
        size = int(stat[2])
        if size <= 0:
            return b""
        chunks: list[bytes] = []
        remaining = size
        while remaining > 0:
            chunk = stm.Read(min(65536, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)
    finally:
        stm = None


def _parse_prop_entries(blob: bytes, header_size: int) -> dict[str, dict[str, Any]]:
    entries: dict[str, dict[str, Any]] = {}
    offset = header_size
    while offset + 16 <= len(blob):
        tag, flags, val_lo, val_hi = struct.unpack_from("<IIII", blob, offset)
        offset += 16
        prop_type = tag & 0xFFFF
        key = f"{tag:08X}"
        if prop_type == _PT_SYSTIME:
            val64 = val_lo | (val_hi << 32)
            entries[key] = {"tag": tag, "type": prop_type, "flags": flags, "value": val64}
        elif prop_type in (_PT_LONG, _PT_BOOLEAN):
            entries[key] = {"tag": tag, "type": prop_type, "flags": flags, "value": val_lo}
        else:
            entries[key] = {"tag": tag, "type": prop_type, "flags": flags, "size": val_lo}
    return entries


def _read_storage_contents(stg: Any, header_size: int) -> tuple[bytes, dict[str, dict[str, Any]], dict[str, Any], list[str]]:
    raw_props = b""
    streams: dict[str, Any] = {}
    sub_storages: list[str] = []
    for stat in stg.EnumElements(0, None):
        elem_name = str(stat[0])
        elem_type = int(stat[1])
        if elem_type == storagecon.STGTY_STORAGE:
            sub_storages.append(elem_name)
        elif elem_name == "__properties_version1.0":
            raw_props = _read_stream_all(stg, elem_name)
        elif elem_name.startswith("__substg1.0_"):
            raw = _read_stream_all(stg, elem_name)
            tag_hex = elem_name[len("__substg1.0_") :]
            if tag_hex.endswith("001F"):
                streams[tag_hex] = raw.decode("utf-16-le")
            else:
                streams[tag_hex] = raw
    prop_entries = _parse_prop_entries(raw_props, header_size)
    return raw_props, prop_entries, streams, sub_storages


def inspect_outlook_msg(path: Path) -> dict[str, Any]:
    """Read back an Outlook .msg compound file via StgOpenStorage for verification."""
    stg = pythoncom.StgOpenStorage(str(path), None, _STGM_READ_EXCL, None, 0)
    try:
        raw_props, prop_entries, streams, sub_storages = _read_storage_contents(stg, 32)
        header_info: dict[str, Any] = {}
        if len(raw_props) >= 32:
            _, next_recip, next_attach, recip_count, attach_count, _ = struct.unpack_from(
                "<8sIIII8s", raw_props, 0
            )
            header_info = {
                "next_recipient_id": next_recip,
                "next_attachment_id": next_attach,
                "recipient_count": recip_count,
                "attachment_count": attach_count,
            }

        recipient_info: dict[str, Any] = {}
        if "__recip_version1.0_#00000000" in sub_storages:
            recip_stg = stg.OpenStorage("__recip_version1.0_#00000000", None, _STGM_READ_EXCL, None, 0)
            try:
                _, recip_props, recip_streams, _ = _read_storage_contents(recip_stg, 8)
                recipient_info = {
                    "properties": recip_props,
                    "streams": recip_streams,
                    "display_name": recip_streams.get("3001001F", ""),
                    "addr_type": recip_streams.get("3002001F", ""),
                    "email_address": recip_streams.get("3003001F", ""),
                    "smtp_address": recip_streams.get("39FE001F", ""),
                }
            finally:
                recip_stg = None

        nameid_streams: list[str] = []
        if "__nameid_version1.0" in sub_storages:
            nameid_stg = stg.OpenStorage("__nameid_version1.0", None, _STGM_READ_EXCL, None, 0)
            try:
                nameid_streams = [str(el[0]) for el in nameid_stg.EnumElements(0, None)]
            finally:
                nameid_stg = None
    finally:
        stg = None

    msg_flags = int(prop_entries.get("0E070003", {}).get("value", 0))
    html_raw = streams.get("10130102", b"")
    body_html = html_raw.decode("utf-8") if isinstance(html_raw, bytes) else str(html_raw)
    conv_idx = streams.get("00710102", b"")

    return {
        "header": header_info,
        "properties": prop_entries,
        "streams": streams,
        "sub_storages": sub_storages,
        "recipient": recipient_info,
        "nameid_streams": sorted(nameid_streams),
        "message_class": streams.get("001A001F", ""),
        "message_flags": msg_flags,
        "unread": (msg_flags & 0x00000001) == 0,
        "unsent_flag": (msg_flags & 0x00000008) != 0,
        "subject": streams.get("0037001F", ""),
        "conversation_topic": streams.get("0070001F", ""),
        "conversation_index": conv_idx,
        "sender_name": streams.get("0C1A001F", ""),
        "sender_email": streams.get("0C1F001F", ""),
        "recipient_name": recipient_info.get("display_name", ""),
        "recipient_email": recipient_info.get("email_address", ""),
        "body_text": streams.get("1000001F", ""),
        "body_html": body_html,
        "internet_message_id": streams.get("1035001F", ""),
        "in_reply_to": streams.get("1042001F", ""),
        "references": streams.get("1039001F", ""),
        "transport_headers": streams.get("007D001F", ""),
    }
