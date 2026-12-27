from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo

import jdatetime

from jarvis.core.text_utils import to_persian_digits


@dataclass
class BusinessCalendar:
    tz_name: str = "Asia/Tehran"
    # Python weekday(): Mon=0..Sun=6. Default Sat-Wed working week (Thu/Fri weekend).
    working_days: tuple[int, ...] = (5, 6, 0, 1, 2)
    work_start_hour: int = 8
    work_end_hour: int = 17
    holidays: frozenset[str] = field(default_factory=frozenset)

    def tzinfo(self) -> ZoneInfo:
        return ZoneInfo(self.tz_name)

    def _to_local(self, dt: datetime) -> datetime:
        tz = self.tzinfo()
        if dt.tzinfo is None:
            return dt.replace(tzinfo=tz)
        return dt.astimezone(tz)

    def is_working_day(self, d: date) -> bool:
        target = self._to_local(d).date() if isinstance(d, datetime) else d
        return target.weekday() in self.working_days and target.isoformat() not in self.holidays

    def add_working_days(self, dt: datetime, n: int) -> datetime:
        if not self.working_days:
            raise ValueError("working_days cannot be empty")
        tz = self.tzinfo()
        local_dt = self._to_local(dt)
        local_time = time(
            hour=local_dt.hour,
            minute=local_dt.minute,
            second=local_dt.second,
            microsecond=local_dt.microsecond,
        )
        if n == 0:
            return local_dt
        step = 1 if n > 0 else -1
        remaining = abs(n)
        current_date = local_dt.date()
        while remaining > 0:
            current_date = current_date + timedelta(days=step)
            if self.is_working_day(current_date):
                remaining -= 1
        return datetime.combine(current_date, local_time, tzinfo=tz)

    def working_hours_between(self, start_dt: datetime, end_dt: datetime) -> float:
        tz = self.tzinfo()
        start_local = self._to_local(start_dt)
        end_local = self._to_local(end_dt)
        if end_local < start_local:
            return -self.working_hours_between(end_local, start_local)
        if end_local == start_local:
            return 0.0

        total_seconds = 0.0
        span_hours = self.work_end_hour - self.work_start_hour
        if span_hours <= 0:
            return 0.0
        current = start_local.date()
        last = end_local.date()
        while current <= last:
            if self.is_working_day(current):
                day_start = datetime(
                    current.year,
                    current.month,
                    current.day,
                    self.work_start_hour,
                    0,
                    tzinfo=tz,
                )
                day_end = day_start + timedelta(hours=span_hours)
                overlap_start = max(start_local, day_start)
                overlap_end = min(end_local, day_end)
                if overlap_end > overlap_start:
                    total_seconds += (overlap_end - overlap_start).total_seconds()
            current = current + timedelta(days=1)
        return total_seconds / 3600.0

    def next_weekday(
        self,
        dt: datetime,
        target_weekday: int,
        strictly_future: bool = True,
    ) -> datetime:
        if not 0 <= target_weekday <= 6:
            raise ValueError(f"target_weekday must be in 0..6, got {target_weekday}")
        tz = self.tzinfo()
        local_dt = self._to_local(dt)
        days_ahead = (target_weekday - local_dt.weekday()) % 7
        if strictly_future and days_ahead == 0:
            days_ahead = 7
        target_date = local_dt.date() + timedelta(days=days_ahead)
        local_time = time(
            hour=local_dt.hour,
            minute=local_dt.minute,
            second=local_dt.second,
            microsecond=local_dt.microsecond,
        )
        return datetime.combine(target_date, local_time, tzinfo=tz)

    @staticmethod
    def gregorian_to_jalali(d: date) -> tuple[int, int, int]:
        target = d.date() if isinstance(d, datetime) else d
        jdate = jdatetime.date.fromgregorian(date=target)
        return (jdate.year, jdate.month, jdate.day)

    @staticmethod
    def jalali_to_gregorian(year: int, month: int, day: int) -> date:
        return jdatetime.date(year, month, day).togregorian()

    def format_jalali(
        self,
        dt: datetime,
        include_time: bool = True,
        persian_digits: bool = False,
    ) -> str:
        local_dt = self._to_local(dt)
        year, month, day = self.gregorian_to_jalali(local_dt.date())
        formatted = f"{year:04d}/{month:02d}/{day:02d}"
        if include_time:
            formatted = f"{formatted} {local_dt.hour:02d}:{local_dt.minute:02d}"
        if persian_digits:
            return to_persian_digits(formatted, preserve_codes=False)
        return formatted
