from __future__ import annotations

from collections.abc import Sequence
import os
from pathlib import Path
import shutil
import subprocess
import sys
from typing import Any
import webbrowser

from jarvis.core.crypto import restrict_path_to_current_user

_DEFAULT_EDGE_CANDIDATES: tuple[Path, ...] = (
    Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
    Path(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
)


class DesktopWindowLauncher:
    """Launches the Jarvis Dashboard in an isolated Microsoft Edge app window or fallback browser."""

    def __init__(
        self,
        profile_dir: Path | str,
        *,
        headless: bool = False,
        edge_paths: Sequence[Path | str] | None = None,
        http_server: Any = None,
    ) -> None:
        self.profile_dir = Path(profile_dir)
        self.headless = bool(headless)
        self._http_server = http_server
        self._edge_candidates: tuple[Path, ...] = (
            tuple(Path(p) for p in edge_paths)
            if edge_paths is not None
            else self._default_candidates()
        )
        self._launched_procs: list[subprocess.Popen[Any]] = []

    @staticmethod
    def _default_candidates() -> tuple[Path, ...]:
        candidates = list(_DEFAULT_EDGE_CANDIDATES)
        local_app = os.environ.get("LOCALAPPDATA")
        if local_app:
            candidates.append(
                Path(local_app) / "Microsoft" / "Edge" / "Application" / "msedge.exe"
            )
        which_edge = shutil.which("msedge") or shutil.which("msedge.exe")
        if which_edge:
            candidates.append(Path(which_edge))
        return tuple(candidates)

    def find_edge_executable(self) -> Path | None:
        for candidate in self._edge_candidates:
            if candidate.is_file():
                return candidate
        return None

    def _compose_url(self, url: str, route_hash: str = "") -> str:
        clean_hash = (route_hash or "").strip().lstrip("#")
        if self._http_server is not None and "token=" in (url or ""):
            return self._http_server.launch_url(route_hash=clean_hash)
        if not clean_hash:
            return url
        base = url.split("#", 1)[0]
        return f"{base}#{clean_hash}"

    def build_launch_command(self, url: str, *, route_hash: str = "") -> list[str] | None:
        edge_exe = self.find_edge_executable()
        if edge_exe is None:
            return None
        target_url = self._compose_url(url, route_hash)
        return [
            str(edge_exe),
            f"--app={target_url}",
            f"--user-data-dir={self.profile_dir}",
            "--window-size=1280,840",
            "--no-first-run",
            "--no-default-browser-check",
        ]

    def open(self, url: str, *, route_hash: str = "") -> dict[str, Any]:
        """Open the Jarvis Dashboard without launching any browser in headless/test mode."""
        target_url = self._compose_url(url, route_hash)
        if self.headless:
            return {
                "launched": False,
                "method": "headless_suppressed",
                "url": target_url,
            }

        edge_exe = self.find_edge_executable()
        if edge_exe is not None:
            cmd = [
                str(edge_exe),
                f"--app={target_url}",
                f"--user-data-dir={self.profile_dir}",
                "--window-size=1280,840",
                "--no-first-run",
                "--no-default-browser-check",
            ]
            existed = self.profile_dir.exists()
            self.profile_dir.mkdir(parents=True, exist_ok=True)
            if not existed:
                restrict_path_to_current_user(self.profile_dir)
            creationflags = 0
            if sys.platform == "win32":
                creationflags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                close_fds=True,
                creationflags=creationflags,
            )
            self._launched_procs = [p for p in self._launched_procs if p.poll() is None]
            self._launched_procs.append(proc)
            return {
                "launched": True,
                "method": "msedge_app",
                "url": target_url,
                "pid": proc.pid,
            }

        opened = webbrowser.open(target_url, new=1)
        return {
            "launched": bool(opened),
            "method": "webbrowser",
            "url": target_url,
        }
