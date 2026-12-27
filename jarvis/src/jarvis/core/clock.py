from __future__ import annotations

from datetime import datetime, timedelta, timezone
import threading
from typing import Protocol
from zoneinfo import ZoneInfo


def _normalize_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


class Clock(Protocol):
    def now_utc(self) -> datetime: ...

    def now_local(self, tz_name: str = "Asia/Tehran") -> datetime: ...

    def iso_utc(self) -> str: ...


class SystemClock:
    def now_utc(self) -> datetime:
        return datetime.now(timezone.utc)

    def now_local(self, tz_name: str = "Asia/Tehran") -> datetime:
        return self.now_utc().astimezone(ZoneInfo(tz_name))

    def iso_utc(self) -> str:
        return self.now_utc().isoformat()


class SimulatedClock:
    def __init__(self, initial_utc: datetime, tz_name: str = "Asia/Tehran") -> None:
        self._now_utc = _normalize_utc(initial_utc)
        self._tz_name = tz_name
        self._lock = threading.RLock()

    def now_utc(self) -> datetime:
        with self._lock:
            return self._now_utc

    def now_local(self, tz_name: str | None = None) -> datetime:
        with self._lock:
            return self._now_utc.astimezone(ZoneInfo(tz_name or self._tz_name))

    def iso_utc(self) -> str:
        with self._lock:
            return self._now_utc.isoformat()

    def advance(
        self,
        seconds: float = 0,
        minutes: float = 0,
        hours: float = 0,
        days: float = 0,
    ) -> datetime:
        with self._lock:
            self._now_utc = self._now_utc + timedelta(
                seconds=seconds,
                minutes=minutes,
                hours=hours,
                days=days,
            )
            return self._now_utc

    def set_time(self, dt: datetime) -> None:
        with self._lock:
            self._now_utc = _normalize_utc(dt)
