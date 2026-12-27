from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
from pathlib import Path
from typing import Any

from jarvis.core.clock import Clock, SimulatedClock
from jarvis.core.config import AppConfig
from simulation.mocks import (
    SimulatedJiraAdapter,
    SimulatedOutlookAdapter,
    SimulatedPIPlannerAdapter,
    SimulatedSqlServerAdapter,
)

DEFAULT_SAMPLES_DIR = Path(__file__).resolve().parents[1] / "samples"


@dataclass
class SimulationBundle:
    outlook: SimulatedOutlookAdapter
    jira: SimulatedJiraAdapter
    sqlserver: SimulatedSqlServerAdapter
    pi_planner: SimulatedPIPlannerAdapter
    events_log: list[dict[str, Any]] = field(default_factory=list)
    seen_event_ids: set[str] = field(default_factory=set)
    ai_outage_active: bool = False


def load_sample_datasets(samples_dir: Path | str | None = None) -> dict[str, Any]:
    root = Path(samples_dir) if samples_dir is not None else DEFAULT_SAMPLES_DIR
    names = (
        "en_sample_emails",
        "fa_sample_emails",
        "jira_issues",
        "calendar_meetings",
        "sql_datasets",
    )
    loaded: dict[str, Any] = {}
    for name in names:
        path = root / f"{name}.json"
        loaded[name] = json.loads(path.read_text(encoding="utf-8"))
    return loaded


def create_simulation_bundle(
    clock: Clock | None = None,
    config: AppConfig | None = None,
    samples_dir: Path | str | None = None,
) -> SimulationBundle:
    sim_clock = clock or SimulatedClock(datetime(2026, 12, 22, 8, 0, 0, tzinfo=timezone.utc))
    sim_config = config or AppConfig(mode="simulation")
    datasets = load_sample_datasets(samples_dir)

    combined_emails = list(datasets["en_sample_emails"]) + list(datasets["fa_sample_emails"])
    jira_payload = datasets["jira_issues"]

    return SimulationBundle(
        outlook=SimulatedOutlookAdapter(
            messages=combined_emails,
            meetings=datasets["calendar_meetings"],
            clock=sim_clock,
            config=sim_config,
        ),
        jira=SimulatedJiraAdapter(
            issues=jira_payload.get("issues", []),
            sprints=jira_payload.get("sprints", []),
            clock=sim_clock,
            config=sim_config,
        ),
        sqlserver=SimulatedSqlServerAdapter(
            datasets=datasets["sql_datasets"],
            clock=sim_clock,
            config=sim_config,
        ),
        pi_planner=SimulatedPIPlannerAdapter(clock=sim_clock),
    )
