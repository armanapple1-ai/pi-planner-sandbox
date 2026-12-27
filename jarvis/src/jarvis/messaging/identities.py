from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from email.utils import parseaddr

from jarvis.ai.specialists import SPECIALIST_ROLES, select_specialist_role
from jarvis.core.config import AppConfig


@dataclass(frozen=True)
class VirtualIdentity:
    email: str
    display_name: str
    role: str
    enabled: bool = True
    allowed_actions: tuple[str, ...] = ()


def _extract_email_address(raw: str) -> str:
    """Extract and lowercase an RFC-5322 email address, returning '' if invalid."""
    text = (raw or "").strip()
    if not text:
        return ""
    _, addr = parseaddr(text)
    cleaned = addr.strip().lower()
    if not cleaned or "@" not in cleaned or any(ch.isspace() for ch in cleaned):
        return ""
    return cleaned


class VirtualIdentityRegistry:
    """Resolves local virtual Jarvis identities and separates them from real recipients."""

    def __init__(self, config: AppConfig) -> None:
        self.config = config
        self._identities: dict[str, VirtualIdentity] = {}
        self._order: list[str] = []
        self._register_from_config(config)

    def _add_identity(
        self,
        email: str,
        display_name: str,
        role: str,
        *,
        enabled: bool = True,
    ) -> None:
        norm_email = _extract_email_address(email)
        if not norm_email:
            return
        resolved_role = (role or "").strip().lower()
        if resolved_role not in SPECIALIST_ROLES:
            resolved_role = select_specialist_role("", norm_email)
        role_actions = tuple(SPECIALIST_ROLES[resolved_role]["allowed_actions"])
        identity = VirtualIdentity(
            email=norm_email,
            display_name=(display_name or resolved_role.title()).strip(),
            role=resolved_role,
            enabled=bool(enabled),
            allowed_actions=role_actions,
        )
        if norm_email not in self._identities:
            self._order.append(norm_email)
        self._identities[norm_email] = identity

    def _register_from_config(self, config: AppConfig) -> None:
        main = config.virtual_identity
        self._add_identity(
            email=main.email,
            display_name=main.display_name,
            role="coordinator",
            enabled=True,
        )
        for email_addr, meta in (main.optional_identities or {}).items():
            if not isinstance(meta, dict):
                continue
            role = str(meta.get("role") or select_specialist_role("", email_addr))
            display_name = str(meta.get("display_name") or f"Jarvis {role.title()}")
            enabled = bool(meta.get("enabled", True))
            self._add_identity(
                email=email_addr,
                display_name=display_name,
                role=role,
                enabled=enabled,
            )

    def is_virtual_address(self, addr: str) -> bool:
        """Return True for any configured virtual identity (enabled or disabled) or *@ai.invalid."""
        norm = _extract_email_address(addr)
        if not norm:
            return False
        return norm in self._identities or norm.endswith("@ai.invalid")

    def is_virtual_recipient(self, addr: str) -> bool:
        return self.resolve(addr) is not None

    def resolve(self, addr: str) -> VirtualIdentity | None:
        norm = _extract_email_address(addr)
        if not norm:
            return None
        identity = self._identities.get(norm)
        if identity is None or not identity.enabled:
            return None
        return identity

    def classify_recipients(
        self, recipients: Iterable[str]
    ) -> tuple[list[VirtualIdentity], list[str]]:
        """Split recipients into (virtual_matches, real_recipients).

        Disabled virtual identities and any *@ai.invalid addresses are ALWAYS
        classified as virtual so they are blocked/stripped from SMTP sends.
        """
        virtual_matches: list[VirtualIdentity] = []
        real_recipients: list[str] = []
        for raw in recipients:
            text = str(raw or "").strip()
            if not text:
                continue
            norm = _extract_email_address(text)
            if norm and norm in self._identities:
                virtual_matches.append(self._identities[norm])
            elif norm and norm.endswith("@ai.invalid"):
                virtual_matches.append(
                    VirtualIdentity(
                        email=norm,
                        display_name=norm,
                        role="coordinator",
                        enabled=False,
                        allowed_actions=(),
                    )
                )
            else:
                real_recipients.append(text)
        return virtual_matches, real_recipients

    def list_identities(self) -> list[VirtualIdentity]:
        return [self._identities[email] for email in self._order]
