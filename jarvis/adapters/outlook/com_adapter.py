from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from email.utils import parseaddr
import logging
from pathlib import Path
import sys
import tempfile
import threading
from typing import Any, TypeVar

from adapters.contracts import AdapterStatus
from adapters.outlook.msg_builder import (
    build_received_email_msg,
    normalize_conversation_topic,
)
from adapters.outlook.validator import get_current_session_id
from jarvis.core.clock import Clock
from jarvis.core.config import AppConfig
from jarvis.core.crypto import restrict_path_to_current_user
from jarvis.core.errors import (
    LOCAL_STORE_UNAVAILABLE,
    OUTLOOK_COM_UNAVAILABLE,
    POLICY_DENIED,
    JarvisError,
)
from jarvis.core.text_utils import preserve_zwnj
from jarvis.messaging.identities import VirtualIdentityRegistry

logger = logging.getLogger(__name__)
_T = TypeVar("_T")
_A = TypeVar("_A")
_RPC_E_CHANGED_MODE = -2147417850


@contextmanager
def _com_apartment_scope() -> Iterator[None]:
    """Initialize STA COM on a Windows worker thread for one call and balance teardown."""
    if sys.platform != "win32":
        yield
        return
    try:
        import pythoncom
    except ImportError:
        yield
        return
    initialized = False
    try:
        pythoncom.CoInitializeEx(pythoncom.COINIT_APARTMENTTHREADED)
        initialized = True
    except Exception as exc:
        hresult = getattr(exc, "hresult", None)
        if hresult is None and exc.args and isinstance(exc.args[0], int):
            hresult = exc.args[0]
        if hresult != _RPC_E_CHANGED_MODE:
            raise
    try:
        yield
    finally:
        if initialized:
            try:
                pythoncom.CoUninitialize()
            except Exception:
                pass

# MAPI DASL property tags
_DASL_CONVERSATION_TOPIC_W = "http://schemas.microsoft.com/mapi/proptag/0x0070001F"
_DASL_CONVERSATION_INDEX = "http://schemas.microsoft.com/mapi/proptag/0x00710102"
_DASL_INTERNET_MESSAGE_ID_W = "http://schemas.microsoft.com/mapi/proptag/0x1035001F"
_DASL_INTERNET_MESSAGE_ID_A = "http://schemas.microsoft.com/mapi/proptag/0x1035001E"
_DASL_SMTP_ADDRESS_W = "http://schemas.microsoft.com/mapi/proptag/0x39FE001F"

# Outlook COM enum constants
_OL_MAIL_ITEM = 0
_OL_POST_ITEM = 6
_OL_FOLDER_DELETED_ITEMS = 3
_OL_FOLDER_SENT_ITEMS = 5
_OL_FOLDER_INBOX = 6
_OL_FOLDER_CALENDAR = 9
_OL_FOLDER_DRAFTS = 16
_WELL_KNOWN_FOLDERS: dict[str, int] = {
    "deleted items": _OL_FOLDER_DELETED_ITEMS,
    "sent items": _OL_FOLDER_SENT_ITEMS,
    "inbox": _OL_FOLDER_INBOX,
    "drafts": _OL_FOLDER_DRAFTS,
}
_OL_NOT_EXCHANGE = 3
_OL_EXCHANGE_STORE_TYPES = frozenset({0, 1, 2, 4})
_OL_MEETING_CANCELLED = 5
_OL_PROP_TEXT = 1
_LOCAL_JARVIS_INBOX_NAME = "Jarvis Inbox"
_SENDER_LIMITATION_NOTE = (
    "Outlook COM restricts modifying SenderEmailAddress on unsent MailItems; "
    "local PostItem in the dedicated local PST store is used to avoid SMTP "
    "spoofing and Exchange sync."
)


def _parse_utc(value: str | datetime) -> datetime:
    if isinstance(value, datetime):
        return (
            value.replace(tzinfo=timezone.utc)
            if value.tzinfo is None
            else value.astimezone(timezone.utc)
        )
    raw = str(value).strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    parsed = datetime.fromisoformat(raw)
    return (
        parsed.replace(tzinfo=timezone.utc)
        if parsed.tzinfo is None
        else parsed.astimezone(timezone.utc)
    )


def _com_dt_to_utc_iso(value: Any) -> str:
    if isinstance(value, datetime):
        dt = (
            value.replace(tzinfo=timezone.utc)
            if value.tzinfo is None
            else value.astimezone(timezone.utc)
        )
        return dt.isoformat()
    if isinstance(value, str) and value.strip():
        return _parse_utc(value).isoformat()
    return ""


def _iter_com_collection_limited(collection: Any, limit: int) -> list[Any]:
    """Lazily read at most ``limit`` items from an Outlook COM collection."""
    cap = max(0, int(limit))
    if collection is None or cap == 0:
        return []
    out: list[Any] = []
    try:
        for item in collection:
            out.append(item)
            if len(out) >= cap:
                break
        return out
    except TypeError:
        count = int(getattr(collection, "Count", 0) or 0)
        upper = min(count, cap)
        for idx in range(1, upper + 1):
            out.append(collection.Item(idx))
        return out


def partition_draft_recipients(
    recipients: list[str],
    config: AppConfig,
    identity_registry: VirtualIdentityRegistry,
) -> tuple[list[str], list[str]]:
    """Separate virtual (enabled, disabled, or unregistered @ai.invalid) from real recipients."""
    configured_virtual: set[str] = set()
    main_email = (config.virtual_identity.email or "").strip().lower()
    if main_email:
        configured_virtual.add(main_email)
    for addr in (config.virtual_identity.optional_identities or {}).keys():
        norm = str(addr or "").strip().lower()
        if norm:
            configured_virtual.add(norm)

    stripped: list[str] = []
    seen_stripped: set[str] = set()
    real_recipients: list[str] = []

    for raw in recipients:
        text = str(raw or "").strip()
        if not text:
            continue
        _, parsed = parseaddr(text)
        extracted = parsed.strip().lower()
        is_virtual = (
            identity_registry.resolve(text) is not None
            or extracted in configured_virtual
            or extracted.endswith("@ai.invalid")
        )
        if is_virtual:
            key = extracted or text.lower()
            if key not in seen_stripped:
                seen_stripped.add(key)
                stripped.append(key)
        else:
            real_recipients.append(text)
    return stripped, real_recipients


def _find_subfolder_by_name(parent: Any, target_name: str) -> Any | None:
    if parent is None:
        return None
    target_lower = target_name.strip().lower()
    for sub in _iter_com_collection(getattr(parent, "Folders", None)):
        if str(getattr(sub, "Name", "") or "").strip().lower() == target_lower:
            return sub
    return None


def _resolve_mailbox_folder(namespace: Any, folder: str) -> Any | None:
    cleaned = folder.strip()
    lower = cleaned.lower()
    if lower in _WELL_KNOWN_FOLDERS:
        return namespace.GetDefaultFolder(_WELL_KNOWN_FOLDERS[lower])

    segments = [seg.strip() for seg in cleaned.replace("\\", "/").split("/") if seg.strip()]
    if not segments:
        return namespace.GetDefaultFolder(_OL_FOLDER_INBOX)

    first_lower = segments[0].lower()
    current: Any | None = None
    if first_lower in _WELL_KNOWN_FOLDERS:
        current = namespace.GetDefaultFolder(_WELL_KNOWN_FOLDERS[first_lower])
        remaining = segments[1:]
    else:
        inbox = namespace.GetDefaultFolder(_OL_FOLDER_INBOX)
        current = _find_subfolder_by_name(inbox, segments[0])
        if current is None:
            current = _find_subfolder_by_name(getattr(inbox, "Parent", None), segments[0])
        remaining = segments[1:]

    for seg in remaining:
        if current is None:
            return None
        current = _find_subfolder_by_name(current, seg)
    return current


def _iter_com_collection(collection: Any) -> list[Any]:
    if collection is None:
        return []
    try:
        return list(collection)
    except TypeError:
        count = int(getattr(collection, "Count", 0) or 0)
        return [collection.Item(idx) for idx in range(1, count + 1)]


def _read_mapi_prop(item: Any, dasl: str) -> Any:
    pa = getattr(item, "PropertyAccessor", None)
    if pa is None:
        return None
    try:
        return pa.GetProperty(dasl)
    except Exception:
        return None


def _coerce_conv_index_hex(raw: Any) -> str:
    if raw is None:
        return ""
    if isinstance(raw, (bytes, bytearray, memoryview)):
        return bytes(raw).hex()
    if isinstance(raw, (tuple, list)):
        try:
            return bytes(int(x) & 0xFF for x in raw).hex()
        except (TypeError, ValueError):
            return ""
    if isinstance(raw, str):
        return raw.strip()
    return ""


def _resolve_recipient_identity(namespace: Any) -> tuple[str, str]:
    name = "Me"
    email = "me@local.invalid"
    try:
        curr = getattr(namespace, "CurrentUser", None)
        if curr is not None:
            raw_name = str(getattr(curr, "Name", "") or "").strip()
            if raw_name:
                name = preserve_zwnj(raw_name)
            addr_entry = getattr(curr, "AddressEntry", None)
            if addr_entry is not None:
                smtp = str(_read_mapi_prop(addr_entry, _DASL_SMTP_ADDRESS_W) or "").strip()
                if not smtp and hasattr(addr_entry, "GetExchangeUser"):
                    try:
                        ex_user = addr_entry.GetExchangeUser()
                        if ex_user is not None:
                            smtp = str(getattr(ex_user, "PrimarySmtpAddress", "") or "").strip()
                    except Exception:
                        pass
                if smtp and "@" in smtp:
                    email = smtp
            if email == "me@local.invalid":
                raw_addr = str(getattr(curr, "Address", "") or "").strip()
                if "@" in raw_addr:
                    email = raw_addr
    except Exception:
        pass
    return name, email


def _is_local_pst_store(store: Any) -> bool:
    """Strictly distinguish standalone local PST stores from Exchange/OST stores."""
    exchange_type = getattr(store, "ExchangeStoreType", None)
    if exchange_type in _OL_EXCHANGE_STORE_TYPES:
        return False
    is_data_file = bool(getattr(store, "IsDataFileStore", False))
    file_path = str(getattr(store, "FilePath", "") or "").strip().lower()
    if file_path.endswith(".ost"):
        return False
    if is_data_file and (exchange_type in (None, _OL_NOT_EXCHANGE)):
        if not file_path.endswith(".pst"):
            return False
        return True
    if exchange_type == _OL_NOT_EXCHANGE and file_path.endswith(".pst"):
        return True
    return False


class RealOutlookComAdapter:
    """Classic Outlook COM adapter with local PST isolation and disconnect recovery.

    Never launches OUTLOOK.EXE automatically, never executes from Session 0, and
    never writes local Jarvis assistant messages into Exchange-synced folders.
    """

    def __init__(
        self,
        config: AppConfig,
        clock: Clock,
        com_client: Any = None,
        *,
        interactive_session_check: Callable[[], bool] | None = None,
    ) -> None:
        self.config = config
        self.clock = clock
        self._com_client = com_client
        self._interactive_session_check = (
            interactive_session_check or self._default_interactive_check
        )
        self._identity_registry = VirtualIdentityRegistry(config)
        self._lock = threading.RLock()
        self._app: Any = None
        self._app_thread_id: int = threading.get_ident()
        self._last_error: str = ""
        self._unsupported_reason: str = ""
        self._connect()

    @staticmethod
    def _default_interactive_check() -> bool:
        if sys.platform != "win32":
            return False
        session_id = get_current_session_id()
        return session_id is not None and session_id != 0

    def _is_cross_thread_real_com(self) -> bool:
        return (
            self._com_client is None
            and sys.platform == "win32"
            and threading.get_ident() != self._app_thread_id
        )

    def _resolve_active_app(self) -> Any:
        if self._com_client is not None:
            if hasattr(self._com_client, "GetActiveObject"):
                return self._com_client.GetActiveObject("Outlook.Application")
            if callable(self._com_client):
                return self._com_client()
            return self._com_client

        try:
            import win32com.client
        except ImportError as exc:
            self._unsupported_reason = "pywin32 (win32com.client) is not installed."
            raise RuntimeError(self._unsupported_reason) from exc

        return win32com.client.GetActiveObject("Outlook.Application")

    def _connect(self) -> bool:
        with self._lock:
            self._unsupported_reason = ""
            if not self._interactive_session_check():
                self._app = None
                self._unsupported_reason = (
                    "Outlook COM automation requires an interactive Windows user session (not Session 0)."
                )
                self._last_error = self._unsupported_reason
                return False
            try:
                app = self._resolve_active_app()
                self._app = app
                self._app_thread_id = threading.get_ident()
                self._last_error = ""
                return True
            except RuntimeError as exc:
                self._app = None
                self._last_error = str(exc)
                return False
            except Exception as exc:
                self._app = None
                self._last_error = str(exc)
                return False

    def _unavailable_error(self, detail: str = "") -> JarvisError:
        return JarvisError(
            component="adapters.outlook",
            code=OUTLOOK_COM_UNAVAILABLE,
            technical_message=detail or self._last_error or "Outlook COM object is disconnected.",
            user_message="Classic Outlook is not connected. Start Outlook and retry.",
            likely_causes=[
                "Classic Outlook (OUTLOOK.EXE) is not running or crashed.",
                "COM session was invalidated after Outlook restart.",
            ],
            suggested_actions=["Start Classic Outlook and retry."],
        )

    def _require_app(self) -> Any:
        with self._lock:
            if self._app is None and not self._unsupported_reason:
                self._connect()
            if self._app is None:
                raise self._unavailable_error()
            return self._app

    def _run_with_app_and_acquire(
        self,
        acquire: Callable[[Any], _A],
        action: Callable[[Any, _A], _T],
        *,
        retry_action_on_error: bool = False,
        wrap_acquire_error: bool = True,
    ) -> _T:
        """Run a COM operation with bounded one-shot auto-reconnect on stale handles.

        ``acquire(app)`` (e.g. ``GetNamespace("MAPI")`` or ``CreateItem``) retries once after
        reconnecting when a stale COM handle throws a non-JarvisError exception.
        ``action(app, resource)`` only retries when ``retry_action_on_error=True`` (pure reads),
        so side-effecting writes (saving drafts or delivering local PST items) are never duplicated.
        """
        if self._is_cross_thread_real_com():
            with self._lock:
                unsupported = self._unsupported_reason
            if unsupported:
                raise self._unavailable_error(unsupported)
            if not self._interactive_session_check():
                with self._lock:
                    self._unsupported_reason = (
                        "Outlook COM automation requires an interactive Windows user session (not Session 0)."
                    )
                    self._last_error = self._unsupported_reason
                raise self._unavailable_error(self._unsupported_reason)
            with _com_apartment_scope():
                local_app: Any = None
                resource: Any = None
                try:
                    try:
                        local_app = self._resolve_active_app()
                    except Exception as exc:
                        with self._lock:
                            self._last_error = str(exc)
                        raise self._unavailable_error(str(exc)) from exc

                    try:
                        resource = acquire(local_app)
                    except JarvisError:
                        raise
                    except Exception as exc:
                        with self._lock:
                            self._last_error = str(exc)
                        local_app = None
                        try:
                            local_app = self._resolve_active_app()
                            resource = acquire(local_app)
                        except JarvisError:
                            raise
                        except Exception as retry_exc:
                            with self._lock:
                                self._last_error = str(retry_exc)
                            if wrap_acquire_error:
                                raise self._unavailable_error(
                                    f"Failed to acquire Outlook COM resource: {retry_exc}"
                                ) from retry_exc
                            raise

                    try:
                        result = action(local_app, resource)
                    except JarvisError:
                        raise
                    except Exception as exc:
                        with self._lock:
                            self._last_error = str(exc)
                        if not retry_action_on_error:
                            raise
                        resource = None
                        local_app = None
                        try:
                            local_app = self._resolve_active_app()
                            resource = acquire(local_app)
                            result = action(local_app, resource)
                        except JarvisError:
                            raise
                        except Exception as retry_exc:
                            with self._lock:
                                self._last_error = str(retry_exc)
                            raise

                    with self._lock:
                        self._last_error = ""
                    return result
                finally:
                    resource = None
                    local_app = None

        with self._lock:
            app = self._require_app()
            try:
                resource = acquire(app)
            except JarvisError:
                raise
            except Exception as exc:
                self._app = None
                self._last_error = str(exc)
                if not self._connect():
                    if wrap_acquire_error:
                        raise self._unavailable_error(
                            f"Failed to acquire Outlook COM resource: {exc}"
                        ) from exc
                    raise
                app = self._app
                try:
                    resource = acquire(app)
                except JarvisError:
                    raise
                except Exception as retry_exc:
                    self._app = None
                    self._last_error = str(retry_exc)
                    if wrap_acquire_error:
                        raise self._unavailable_error(
                            f"Failed to acquire Outlook COM resource: {retry_exc}"
                        ) from retry_exc
                    raise

            try:
                result = action(app, resource)
            except JarvisError:
                raise
            except Exception as exc:
                self._last_error = str(exc)
                if not retry_action_on_error:
                    raise
                self._app = None
                if not self._connect():
                    raise
                app = self._app
                try:
                    resource = acquire(app)
                    result = action(app, resource)
                except JarvisError:
                    raise
                except Exception as retry_exc:
                    self._app = None
                    self._last_error = str(retry_exc)
                    raise

            self._last_error = ""
            return result

    def _run_with_namespace(
        self,
        action: Callable[[Any], _T],
        *,
        retry_action_on_error: bool = False,
    ) -> _T:
        return self._run_with_app_and_acquire(
            lambda app: app.GetNamespace("MAPI"),
            lambda _app, ns: action(ns),
            retry_action_on_error=retry_action_on_error,
            wrap_acquire_error=True,
        )

    def _get_namespace(self) -> Any:
        return self._run_with_app_and_acquire(
            lambda app: app.GetNamespace("MAPI"),
            lambda _app, ns: ns,
            retry_action_on_error=False,
            wrap_acquire_error=True,
        )

    def _find_local_jarvis_store(self, namespace: Any) -> Any:
        target_name = (self.config.outlook.local_store_name or "Jarvis Local").strip().lower()
        stores = _iter_com_collection(getattr(namespace, "Stores", None))
        for store in stores:
            display_name = str(getattr(store, "DisplayName", "") or "").strip().lower()
            if display_name == target_name and _is_local_pst_store(store):
                return store

        raise JarvisError(
            component="adapters.outlook",
            code=LOCAL_STORE_UNAVAILABLE,
            technical_message=(
                f"Dedicated local PST store {self.config.outlook.local_store_name!r} "
                "was not found. Refusing to write local Jarvis messages into an Exchange mailbox."
            ),
            user_message=(
                "The local 'Jarvis Local' PST store is not mounted in Outlook. "
                "Local assistant messages will not be written to your Exchange mailbox."
            ),
            likely_causes=[
                "No standalone PST store named 'Jarvis Local' exists in Outlook.",
                "Only Exchange/OST stores are currently mounted.",
            ],
            suggested_actions=[
                "Create or attach a local PST file named 'Jarvis Local' in Outlook."
            ],
        )

    def _get_or_create_local_jarvis_inbox(self, namespace: Any) -> tuple[Any, Any]:
        store = self._find_local_jarvis_store(namespace)
        root = store.GetRootFolder()
        for folder in _iter_com_collection(getattr(root, "Folders", None)):
            if str(getattr(folder, "Name", "") or "").strip().lower() == _LOCAL_JARVIS_INBOX_NAME.lower():
                return store, folder
        new_folder = root.Folders.Add(_LOCAL_JARVIS_INBOX_NAME)
        return store, new_folder

    def _mail_item_to_dict(self, item: Any, folder_name: str, *, is_local: bool) -> dict[str, Any]:
        body_text = preserve_zwnj(str(getattr(item, "Body", "") or ""))
        subject = preserve_zwnj(str(getattr(item, "Subject", "") or ""))
        raw_html = ""
        try:
            raw_html = str(getattr(item, "HTMLBody", "") or "")
        except Exception:
            raw_html = ""

        raw_topic = str(
            getattr(item, "ConversationTopic", "")
            or _read_mapi_prop(item, _DASL_CONVERSATION_TOPIC_W)
            or ""
        ).strip()
        conv_topic = preserve_zwnj(raw_topic) if raw_topic else normalize_conversation_topic(subject)

        raw_conv_idx = _read_mapi_prop(item, _DASL_CONVERSATION_INDEX)
        if raw_conv_idx is None:
            raw_conv_idx = getattr(item, "ConversationIndex", None)
        conv_index = _coerce_conv_index_hex(raw_conv_idx)

        inet_msg_id = str(
            _read_mapi_prop(item, _DASL_INTERNET_MESSAGE_ID_W)
            or _read_mapi_prop(item, _DASL_INTERNET_MESSAGE_ID_A)
            or getattr(item, "InternetMessageID", "")
            or ""
        ).strip()

        sender_email = str(getattr(item, "SenderEmailAddress", "") or "")
        if str(getattr(item, "SenderEmailType", "") or "").upper() == "EX":
            sender_obj = getattr(item, "Sender", None)
            resolved_smtp = ""
            if sender_obj is not None:
                resolved_smtp = str(_read_mapi_prop(sender_obj, _DASL_SMTP_ADDRESS_W) or "").strip()
                if not resolved_smtp and hasattr(sender_obj, "GetExchangeUser"):
                    try:
                        ex = sender_obj.GetExchangeUser()
                        if ex is not None:
                            resolved_smtp = str(getattr(ex, "PrimarySmtpAddress", "") or "").strip()
                    except Exception:
                        pass
            if resolved_smtp:
                sender_email = resolved_smtp

        message_class = str(getattr(item, "MessageClass", "") or "")
        jarvis_sender = ""
        jarvis_conv_id = ""
        user_props = getattr(item, "UserProperties", None)
        if user_props is not None and hasattr(user_props, "Find"):
            try:
                p_sender = user_props.Find("JarvisSender")
                if p_sender is not None:
                    jarvis_sender = str(getattr(p_sender, "Value", "") or "").strip()
            except Exception:
                pass
            try:
                p_conv = user_props.Find("JarvisConversationId")
                if p_conv is not None:
                    jarvis_conv_id = str(getattr(p_conv, "Value", "") or "").strip()
            except Exception:
                pass

        is_jarvis = message_class.strip().lower().startswith("ipm.post.jarvis") or bool(jarvis_sender)
        resolved_sender = (
            (jarvis_sender or sender_email or "jarvis@ai.invalid")
            if is_jarvis
            else sender_email
        )
        resolved_conv_id = (
            (jarvis_conv_id or str(getattr(item, "ConversationID", "") or ""))
            if is_jarvis
            else str(getattr(item, "ConversationID", "") or "")
        )
        received_raw = getattr(item, "ReceivedTime", "") or getattr(item, "SentOn", "")

        return {
            "id": str(getattr(item, "EntryID", "") or ""),
            "message_id": str(getattr(item, "EntryID", "") or ""),
            "conversation_id": resolved_conv_id,
            "conversation_topic": conv_topic,
            "conversation_index": conv_index,
            "internet_message_id": inet_msg_id,
            "message_class": message_class,
            "is_jarvis_assistant": is_jarvis,
            "folder": folder_name,
            "sender": resolved_sender,
            "sender_name": preserve_zwnj(str(getattr(item, "SenderName", "") or "")),
            "to": str(getattr(item, "To", "") or ""),
            "subject": subject,
            "body_text": body_text,
            "body_html": raw_html,
            "received_at_utc": _com_dt_to_utc_iso(received_raw),
            "unread": bool(getattr(item, "UnRead", False)),
            "is_local_pst": is_local,
            "synced_to_exchange": not is_local,
            "source": "outlook_com",
        }

    def _normalize_message_item(self, item: Any, folder_name: str, *, is_local: bool) -> dict[str, Any]:
        return self._mail_item_to_dict(item, folder_name, is_local=is_local)

    def get_current_user_email(self) -> str:
        try:
            return self._run_with_namespace(
                lambda ns: _resolve_recipient_identity(ns)[1],
                retry_action_on_error=True,
            )
        except Exception:
            return ""

    def status(self) -> AdapterStatus:
        checked_at = self.clock.iso_utc()
        with self._lock:
            unsupported = self._unsupported_reason
        if unsupported:
            return AdapterStatus(
                name="outlook",
                state="unsupported",
                message=unsupported,
                details={"local_store_name": self.config.outlook.local_store_name},
                checked_at_utc=checked_at,
            )
        try:
            version = self._run_with_app_and_acquire(
                lambda app: str(getattr(app, "Version", "") or ""),
                lambda _app, ver: ver,
                retry_action_on_error=False,
                wrap_acquire_error=False,
            )
            return AdapterStatus(
                name="outlook",
                state="real",
                message="Connected to Classic Outlook via COM.",
                details={
                    "outlook_version": version,
                    "local_store_name": self.config.outlook.local_store_name,
                    "opt_in_mailbox_monitoring": self.config.outlook.opt_in_mailbox_monitoring,
                },
                checked_at_utc=checked_at,
            )
        except Exception as exc:
            with self._lock:
                unsupported_after = self._unsupported_reason
                last_err = self._last_error
            if unsupported_after:
                return AdapterStatus(
                    name="outlook",
                    state="unsupported",
                    message=unsupported_after,
                    details={"local_store_name": self.config.outlook.local_store_name},
                    checked_at_utc=checked_at,
                )
            msg = (
                exc.technical_message
                if isinstance(exc, JarvisError)
                else (last_err or f"Outlook COM connection dropped: {exc}")
            )
            return AdapterStatus(
                name="outlook",
                state="disconnected",
                message=msg or "Classic Outlook COM is not connected.",
                details={"local_store_name": self.config.outlook.local_store_name},
                checked_at_utc=checked_at,
            )

    def reconnect(self) -> bool:
        with self._lock:
            self._app = None
            return self._connect()

    def _is_folder_authorized(self, folder: str, authorized: bool) -> bool:
        if folder.strip().lower() == _LOCAL_JARVIS_INBOX_NAME.lower():
            return True
        if authorized or self.config.outlook.opt_in_mailbox_monitoring:
            return True
        monitored = {f.strip().lower() for f in (self.config.outlook.monitored_folders or [])}
        return folder.strip().lower() in monitored

    def list_messages(
        self, folder: str = "Inbox", limit: int = 50, *, authorized: bool = False
    ) -> list[dict[str, Any]]:
        if not self._is_folder_authorized(folder, authorized):
            raise JarvisError(
                component="adapters.outlook",
                code=POLICY_DENIED,
                technical_message=(
                    f"Mailbox folder {folder!r} read denied because opt_in_mailbox_monitoring is disabled."
                ),
                user_message=(
                    "Mailbox monitoring is disabled by default. Use Forward/Reply to Jarvis "
                    "or enable opt-in monitoring for specific folders."
                ),
            )

        def _read(namespace: Any) -> list[dict[str, Any]]:
            if folder.strip().lower() == _LOCAL_JARVIS_INBOX_NAME.lower():
                _, target_folder = self._get_or_create_local_jarvis_inbox(namespace)
                is_local = True
            else:
                target_folder = _resolve_mailbox_folder(namespace, folder)
                if target_folder is None:
                    return []
                is_local = _is_local_pst_store(getattr(target_folder, "Store", None))
            collection = getattr(target_folder, "Items", None)
            if collection is not None and hasattr(collection, "Sort"):
                is_sent_folder = folder.strip().lower() in {"sent", "sent items", "sent mail"}
                if is_sent_folder:
                    try:
                        collection.Sort("[SentOn]", True)
                    except Exception:
                        try:
                            collection.Sort("[ReceivedTime]", True)
                        except Exception:
                            pass
                else:
                    try:
                        collection.Sort("[ReceivedTime]", True)
                    except Exception:
                        pass
            items = _iter_com_collection_limited(collection, limit)
            return [
                self._normalize_message_item(item, folder, is_local=is_local)
                for item in items
            ]

        return self._run_with_namespace(_read, retry_action_on_error=True)

    def get_message(self, message_id: str) -> dict[str, Any] | None:
        def _read(namespace: Any) -> dict[str, Any] | None:
            # Check local Jarvis store first.
            try:
                _, local_folder = self._get_or_create_local_jarvis_inbox(namespace)
                for item in _iter_com_collection(getattr(local_folder, "Items", None)):
                    if str(getattr(item, "EntryID", "") or "") == message_id:
                        return self._normalize_message_item(
                            item, _LOCAL_JARVIS_INBOX_NAME, is_local=True
                        )
            except JarvisError as exc:
                if exc.code != LOCAL_STORE_UNAVAILABLE:
                    raise
            if self.config.outlook.opt_in_mailbox_monitoring:
                inbox = namespace.GetDefaultFolder(_OL_FOLDER_INBOX)
                is_local = _is_local_pst_store(getattr(inbox, "Store", None))
                for item in _iter_com_collection(getattr(inbox, "Items", None)):
                    if str(getattr(item, "EntryID", "") or "") == message_id:
                        return self._normalize_message_item(item, "Inbox", is_local=is_local)
            return None

        return self._run_with_namespace(_read, retry_action_on_error=True)

    def get_conversation(self, conversation_id: str) -> list[dict[str, Any]]:
        def _read(namespace: Any) -> list[dict[str, Any]]:
            results: list[dict[str, Any]] = []
            try:
                _, local_folder = self._get_or_create_local_jarvis_inbox(namespace)
                for item in _iter_com_collection(getattr(local_folder, "Items", None)):
                    if str(getattr(item, "ConversationID", "") or "") == conversation_id:
                        results.append(
                            self._normalize_message_item(
                                item, _LOCAL_JARVIS_INBOX_NAME, is_local=True
                            )
                        )
            except JarvisError as exc:
                if exc.code != LOCAL_STORE_UNAVAILABLE:
                    raise
            if self.config.outlook.opt_in_mailbox_monitoring:
                inbox = namespace.GetDefaultFolder(_OL_FOLDER_INBOX)
                is_local = _is_local_pst_store(getattr(inbox, "Store", None))
                for item in _iter_com_collection(getattr(inbox, "Items", None)):
                    if str(getattr(item, "ConversationID", "") or "") == conversation_id:
                        results.append(
                            self._normalize_message_item(item, "Inbox", is_local=is_local)
                        )
            return results

        return self._run_with_namespace(_read, retry_action_on_error=True)

    def list_calendar_events(
        self, start_utc: str | datetime, end_utc: str | datetime
    ) -> list[dict[str, Any]]:
        start_dt = _parse_utc(start_utc)
        end_dt = _parse_utc(end_utc)

        def _read(namespace: Any) -> list[dict[str, Any]]:
            cal_folder = namespace.GetDefaultFolder(_OL_FOLDER_CALENDAR)
            items = _iter_com_collection(getattr(cal_folder, "Items", None))
            events: list[dict[str, Any]] = []
            for item in items:
                raw_start = _com_dt_to_utc_iso(getattr(item, "Start", ""))
                raw_end = _com_dt_to_utc_iso(getattr(item, "End", ""))
                if not raw_start:
                    continue
                item_start = _parse_utc(raw_start)
                item_end = _parse_utc(raw_end) if raw_end else item_start
                if item_end < start_dt or item_start > end_dt:
                    continue
                meeting_status = getattr(item, "MeetingStatus", 1)
                subj = preserve_zwnj(str(getattr(item, "Subject", "") or ""))
                events.append(
                    {
                        "id": str(getattr(item, "EntryID", "") or ""),
                        "title": subj,
                        "subject": subj,
                        "start_utc": item_start.isoformat(),
                        "end_utc": item_end.isoformat(),
                        "location": str(getattr(item, "Location", "") or ""),
                        "organizer": str(getattr(item, "Organizer", "") or ""),
                        "cancelled": meeting_status == _OL_MEETING_CANCELLED,
                        "source": "outlook_com",
                    }
                )
            return events

        return self._run_with_namespace(_read, retry_action_on_error=True)

    def _stamp_jarvis_user_properties(self, item: Any, msg: dict[str, Any]) -> None:
        user_props = getattr(item, "UserProperties", None)
        if user_props is None:
            return
        meta_pairs = {
            "JarvisMessageId": str(msg.get("message_id") or msg.get("id") or ""),
            "JarvisConversationId": str(msg.get("jarvis_conversation_id") or msg.get("conversation_id") or ""),
            "JarvisSender": str(msg.get("sender_address") or self.config.virtual_identity.email or "jarvis@ai.invalid"),
        }
        for prop_name, prop_val in meta_pairs.items():
            if prop_val:
                try:
                    prop = user_props.Add(prop_name, _OL_PROP_TEXT)
                    prop.Value = prop_val
                except Exception:
                    pass

    def create_local_assistant_message(self, msg: dict[str, Any]) -> dict[str, Any]:
        """Deliver a local Jarvis message as an IPM.Note .msg (or PostItem fallback) in Outlook."""
        return self._run_with_namespace(
            lambda namespace: self._create_local_assistant_message_in_namespace(namespace, msg),
            retry_action_on_error=False,
        )

    def _create_local_assistant_message_in_namespace(
        self, namespace: Any, msg: dict[str, Any]
    ) -> dict[str, Any]:
        # Never use the default mailbox, even for legacy or per-message overrides.
        store, target_folder = self._get_or_create_local_jarvis_inbox(namespace)
        delivery_target = "local_pst"
        is_local = True
        synced_to_exchange_possible = False
        folder_name = _LOCAL_JARVIS_INBOX_NAME

        subject = preserve_zwnj(str(msg.get("subject") or "Jarvis Reply"))
        body_text = preserve_zwnj(str(msg.get("body_text") or msg.get("body") or ""))
        sender_name = preserve_zwnj(
            str(
                msg.get("sender_name")
                or msg.get("display_name")
                or self.config.virtual_identity.display_name
                or "Jarvis"
            )
        )
        sender_address = str(
            msg.get("sender_address")
            or msg.get("sender_email")
            or self.config.virtual_identity.email
            or "jarvis@ai.invalid"
        ).strip()
        unread = bool(msg.get("unread", True))
        use_msg_format = bool(
            msg.get("use_received_email_msg_format", self.config.outlook.use_received_email_msg_format)
        )
        store_name = str(
            getattr(store, "DisplayName", "")
            or (self.config.outlook.local_store_name if is_local else "Main Mailbox")
        )

        fallback_reason = ""
        if use_msg_format and hasattr(namespace, "OpenSharedItem"):
            recip_name, recip_email = _resolve_recipient_identity(namespace)
            raw_rx = msg.get("received_at_utc")
            rx_utc = _parse_utc(raw_rx) if raw_rx else self.clock.now_utc()
            tmp_path: Path | None = None
            moved_to_pst = False
            try:
                with tempfile.NamedTemporaryFile(
                    prefix="jarvis_msg_", suffix=".msg", delete=False
                ) as tmp_file:
                    tmp_path = Path(tmp_file.name)
                restrict_path_to_current_user(tmp_path)
                msg_meta = build_received_email_msg(
                    tmp_path,
                    subject=subject,
                    body_text=body_text,
                    body_html=msg.get("body_html"),
                    sender_name=sender_name,
                    sender_email=sender_address,
                    recipient_name=recip_name,
                    recipient_email=recip_email,
                    received_utc=rx_utc,
                    unread=unread,
                    importance=int(msg.get("importance", 1)),
                    conversation_id=str(msg.get("conversation_id") or ""),
                    conversation_topic=msg.get("conversation_topic"),
                    parent_conversation_index=(
                        msg.get("parent_conversation_index") or msg.get("conversation_index")
                    ),
                    in_reply_to=str(msg.get("in_reply_to") or ""),
                    references=str(msg.get("references") or ""),
                    message_id=str(msg.get("internet_message_id") or ""),
                )
                imported = namespace.OpenSharedItem(str(tmp_path))
                self._stamp_jarvis_user_properties(imported, msg)
                imported.UnRead = unread
                moved = imported.Move(target_folder)
                moved_to_pst = True
                final_item = moved if moved is not None else imported
                final_item.Save()
                final_entry_id = str(getattr(final_item, "EntryID", "") or "")
                final_conv_id = str(
                    getattr(final_item, "ConversationID", "")
                    or msg.get("conversation_id")
                    or ""
                )
                imported = moved = final_item = None
                # NEVER call .Send()
                return {
                    "entry_id": final_entry_id,
                    "conversation_id": final_conv_id,
                    "conversation_topic": msg_meta["conversation_topic"],
                    "conversation_index": msg_meta["conversation_index_hex"],
                    "internet_message_id": msg_meta["internet_message_id"],
                    "subject": subject,
                    "body_text": body_text,
                    "sender_name": sender_name,
                    "sender_address": sender_address,
                    "store_name": store_name,
                    "folder": folder_name,
                    "folder_name": folder_name,
                    "delivery_target": delivery_target,
                    "delivery_format": "ipm_note_msg",
                    "item_type": "MailItem",
                    "message_class": "IPM.Note",
                    "unread": unread,
                    "is_local_pst": is_local,
                    "synced_to_exchange": synced_to_exchange_possible,
                    "synced_to_exchange_possible": synced_to_exchange_possible,
                    "sent": False,
                    "delivered_at_utc": self.clock.iso_utc(),
                }
            except Exception as exc:
                if moved_to_pst:
                    raise  # A fallback here would duplicate an already imported message.
                fallback_reason = str(exc)
                logger.warning("OpenSharedItem .msg import failed, falling back to PostItem: %s", exc)
            finally:
                imported = moved = final_item = None
                if tmp_path is not None:
                    try:
                        tmp_path.unlink(missing_ok=True)
                    except OSError:
                        pass

        # Fallback: create local PostItem in target_folder
        item = target_folder.Items.Add(_OL_POST_ITEM)
        item.Subject = subject
        item.Body = body_text
        item.UnRead = unread
        try:
            item.MessageClass = "IPM.Post.Jarvis"
        except Exception:
            pass
        self._stamp_jarvis_user_properties(item, msg)
        item.Save()

        result: dict[str, Any] = {
            "entry_id": str(getattr(item, "EntryID", "") or ""),
            "conversation_id": str(msg.get("conversation_id") or ""),
            "conversation_topic": str(
                msg.get("conversation_topic") or normalize_conversation_topic(subject)
            ),
            "subject": subject,
            "body_text": body_text,
            "sender_name": sender_name,
            "sender_address": sender_address,
            "store_name": store_name,
            "folder": folder_name,
            "folder_name": folder_name,
            "delivery_target": delivery_target,
            "delivery_format": "post_item_fallback",
            "item_type": "PostItem",
            "unread": unread,
            "is_local_pst": is_local,
            "synced_to_exchange": synced_to_exchange_possible,
            "synced_to_exchange_possible": synced_to_exchange_possible,
            "sent": False,
            "sender_limitation_note": _SENDER_LIMITATION_NOTE,
            "delivered_at_utc": self.clock.iso_utc(),
        }
        if fallback_reason:
            result["fallback_reason"] = fallback_reason
        return result

    def create_draft(self, to: list[str], subject: str, body: str) -> dict[str, Any]:
        """Create a real Outlook draft ONLY, strictly stripping all virtual recipients."""
        stripped, real_recipients = partition_draft_recipients(
            to, self.config, self._identity_registry
        )
        if not real_recipients:
            raise JarvisError(
                component="adapters.outlook",
                code=POLICY_DENIED,
                technical_message=(
                    "Refused to create Outlook mailbox draft containing only virtual Jarvis recipients."
                ),
                user_message=(
                    "Virtual Jarvis addresses cannot be used in Outlook drafts. "
                    "Use the local 'Forward to Jarvis' or 'Reply to Jarvis' action instead."
                ),
            )

        def _save_draft(_app: Any, mail: Any) -> dict[str, Any]:
            mail.To = "; ".join(real_recipients)
            mail.Subject = preserve_zwnj(subject)
            mail.Body = preserve_zwnj(body)
            mail.Save()  # NEVER call mail.Send()
            return {
                "draft_id": str(getattr(mail, "EntryID", "") or ""),
                "entry_id": str(getattr(mail, "EntryID", "") or ""),
                "to": real_recipients,
                "stripped_virtual_recipients": stripped,
                "subject": preserve_zwnj(subject),
                "saved_as_draft": True,
                "sent": False,
                "created_at_utc": self.clock.iso_utc(),
            }

        return self._run_with_app_and_acquire(
            lambda app: app.CreateItem(_OL_MAIL_ITEM),
            _save_draft,
            retry_action_on_error=False,
            wrap_acquire_error=True,
        )

    def capture_selected_message(self) -> dict[str, Any] | None:
        def _capture(app: Any, _unused: None) -> dict[str, Any] | None:
            explorer = app.ActiveExplorer()
            if explorer is not None:
                selection = getattr(explorer, "Selection", None)
                items = _iter_com_collection(selection)
                if items:
                    return self._normalize_message_item(items[0], "Selection", is_local=False)
            inspector = app.ActiveInspector()
            if inspector is not None:
                current = getattr(inspector, "CurrentItem", None)
                if current is not None:
                    return self._normalize_message_item(current, "Inspector", is_local=False)
            return None

        try:
            return self._run_with_app_and_acquire(
                lambda _app: None,
                _capture,
                retry_action_on_error=True,
                wrap_acquire_error=False,
            )
        except JarvisError:
            raise
        except Exception as exc:
            with self._lock:
                self._last_error = str(exc)
            return None
