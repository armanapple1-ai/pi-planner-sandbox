from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any

from adapters.contracts import AdapterStatus
from jarvis.core.clock import Clock
from jarvis.core.config import AppConfig, PIPlannerConfig


@dataclass(frozen=True)
class PIPlannerContractDoc:
    """Documents the modular extension points required when a PI Planner API is supplied."""

    contract_version: str = "1.0-draft"
    supplied: bool = False
    required_methods: tuple[str, ...] = (
        "list_teams() -> list[dict]",
        "get_pi_capacity(pi_name: str | None = None) -> dict",
        "get_story_dependencies(story_key: str) -> list[dict]",
    )
    auth_expectations: str = "Corporate SSO / token stored in DPAPI SecretStore (never plaintext config)."
    freshness_expectations: str = "Every returned record must include fetched_at_utc and fresh boolean."
    notes: list[str] = field(
        default_factory=lambda: [
            "No real PI Planner API specification or endpoints have been supplied yet.",
            "Do not invent fake endpoints or mock production data; supply a concrete adapter once contracted.",
        ]
    )

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class StubPIPlannerAdapter:
    """Honest production stub reporting unsupported until a PI Planner API contract is supplied."""

    def __init__(self, config: AppConfig | PIPlannerConfig, clock: Clock) -> None:
        self.pi_config: PIPlannerConfig = (
            config.pi_planner if isinstance(config, AppConfig) else config
        )
        self.clock = clock
        self.contract_doc = PIPlannerContractDoc()

    def status(self) -> AdapterStatus:
        return AdapterStatus(
            name="pi_planner",
            state="unsupported",
            message="PI Planner API contract not yet supplied",
            details={
                "adapter_mode": self.pi_config.adapter_mode,
                "contract_doc": self.contract_doc.to_dict(),
            },
            checked_at_utc=self.clock.iso_utc(),
        )

    def list_teams(self) -> list[dict[str, Any]]:
        return []

    def get_pi_capacity(self, pi_name: str | None = None) -> dict[str, Any]:
        return {
            "supported": False,
            "pi_name": pi_name,
            "reason": "PI Planner API contract not yet supplied",
        }

    def get_story_dependencies(self, story_key: str) -> list[dict[str, Any]]:
        return []
