from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from adapters.contracts import (
        ADAPTER_STATES,
        AdapterStatus,
        JiraAdapter,
        OutlookAdapter,
        PIPlannerAdapter,
        SqlServerAdapter,
    )
    from adapters.registry import AdapterBundle, AdapterRegistry

__all__ = [
    "ADAPTER_STATES",
    "AdapterBundle",
    "AdapterRegistry",
    "AdapterStatus",
    "JiraAdapter",
    "OutlookAdapter",
    "PIPlannerAdapter",
    "SqlServerAdapter",
]


def __getattr__(name: str):
    if name in {
        "ADAPTER_STATES",
        "AdapterStatus",
        "JiraAdapter",
        "OutlookAdapter",
        "PIPlannerAdapter",
        "SqlServerAdapter",
    }:
        from adapters import contracts

        return getattr(contracts, name)
    if name in {"AdapterBundle", "AdapterRegistry"}:
        from adapters import registry

        return getattr(registry, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
