from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from adapters.contracts import (
    AdapterStatus,
    JiraAdapter,
    OutlookAdapter,
    PIPlannerAdapter,
    SqlServerAdapter,
)
from adapters.jira.client import RealJiraAdapter
from adapters.outlook.com_adapter import RealOutlookComAdapter
from adapters.pi_planner.client import RealPIPlannerAdapter
from adapters.pi_planner.interface import StubPIPlannerAdapter
from adapters.sqlserver.client import RealSqlServerAdapter
from jarvis.core.clock import Clock
from jarvis.core.config import AppConfig
from jarvis.core.crypto import SecretStore
from jarvis.core.errors import PRODUCTION_MOCK_FORBIDDEN, JarvisError


@dataclass
class AdapterBundle:
    outlook: OutlookAdapter
    jira: JiraAdapter
    sqlserver: SqlServerAdapter
    pi_planner: PIPlannerAdapter

    def as_tuple(self) -> tuple[OutlookAdapter, JiraAdapter, SqlServerAdapter, PIPlannerAdapter]:
        return (self.outlook, self.jira, self.sqlserver, self.pi_planner)

    def all_statuses(self) -> dict[str, AdapterStatus]:
        return {
            "outlook": self.outlook.status(),
            "jira": self.jira.status(),
            "sqlserver": self.sqlserver.status(),
            "pi_planner": self.pi_planner.status(),
        }


class AdapterRegistry:
    """Resolves real vs simulated corporate adapters with a strict production guard."""

    def __init__(
        self,
        config: AppConfig,
        secret_store: SecretStore,
        clock: Clock,
        simulator_bundle: Any = None,
        *,
        outlook_com_client: Any = None,
        jira_session: Any = None,
        sql_connector: Any = None,
        pi_planner_bridge: dict[str, str] | None = None,
    ) -> None:
        self.config = config
        self.secret_store = secret_store
        self.clock = clock

        mode = (config.mode or "").strip().lower()
        if mode == "production":
            if simulator_bundle is not None:
                raise JarvisError(
                    component="adapters.registry",
                    code=PRODUCTION_MOCK_FORBIDDEN,
                    technical_message=(
                        "Refused simulator_bundle in production mode; simulated adapters "
                        "and mock corporate records are strictly forbidden."
                    ),
                    user_message="Simulated data cannot be used while running in production mode.",
                )
            bridge = pi_planner_bridge if isinstance(pi_planner_bridge, dict) else {}
            bridge_url = str(bridge.get("base_url") or "").strip()
            bridge_token = str(bridge.get("token") or "").strip()
            adapter_mode = (config.pi_planner.adapter_mode or "").strip().lower()
            if (bridge_url and bridge_token) or adapter_mode == "local_bridge":
                pi_adapter: PIPlannerAdapter = RealPIPlannerAdapter(
                    config,
                    clock,
                    base_url=bridge_url or config.pi_planner.base_url,
                    token=bridge_token,
                )
            else:
                pi_adapter = StubPIPlannerAdapter(config, clock)
            self._bundle = AdapterBundle(
                outlook=RealOutlookComAdapter(config, clock, com_client=outlook_com_client),
                jira=RealJiraAdapter(config, secret_store, clock, session=jira_session),
                sqlserver=RealSqlServerAdapter(config, secret_store, clock, connector=sql_connector),
                pi_planner=pi_adapter,
            )
            self._assert_no_simulated_in_production()
        elif mode == "simulation":
            if simulator_bundle is None:
                from simulation.dataset import create_simulation_bundle

                simulator_bundle = create_simulation_bundle(clock=clock, config=config)
            self._bundle = AdapterBundle(
                outlook=simulator_bundle.outlook,
                jira=simulator_bundle.jira,
                sqlserver=simulator_bundle.sqlserver,
                pi_planner=simulator_bundle.pi_planner,
            )
        else:
            raise ValueError(f"Unsupported AppConfig.mode: {config.mode!r}")

    def _assert_no_simulated_in_production(self) -> None:
        for name, st in self._bundle.all_statuses().items():
            if st.state == "simulated":
                raise JarvisError(
                    component="adapters.registry",
                    code=PRODUCTION_MOCK_FORBIDDEN,
                    technical_message=f"Adapter '{name}' reported simulated state in production mode.",
                    user_message="Simulated adapter detected in production mode and blocked.",
                )

    @property
    def outlook(self) -> OutlookAdapter:
        return self._bundle.outlook

    @property
    def jira(self) -> JiraAdapter:
        return self._bundle.jira

    @property
    def sqlserver(self) -> SqlServerAdapter:
        return self._bundle.sqlserver

    @property
    def pi_planner(self) -> PIPlannerAdapter:
        return self._bundle.pi_planner

    def get_adapters(self) -> tuple[OutlookAdapter, JiraAdapter, SqlServerAdapter, PIPlannerAdapter]:
        return self._bundle.as_tuple()

    def bundle(self) -> AdapterBundle:
        return self._bundle

    def all_statuses(self) -> dict[str, AdapterStatus]:
        return self._bundle.all_statuses()

    def close(self) -> None:
        for adapter in self._bundle.as_tuple():
            closer = getattr(adapter, "close", None)
            if callable(closer):
                try:
                    closer()
                except Exception:
                    pass
