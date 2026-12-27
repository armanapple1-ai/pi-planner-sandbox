from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from adapters.outlook.com_adapter import RealOutlookComAdapter
    from adapters.outlook.validator import OutlookValidator

__all__ = ["OutlookValidator", "RealOutlookComAdapter"]


def __getattr__(name: str):
    if name == "OutlookValidator":
        from adapters.outlook.validator import OutlookValidator

        return OutlookValidator
    if name == "RealOutlookComAdapter":
        from adapters.outlook.com_adapter import RealOutlookComAdapter

        return RealOutlookComAdapter
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
