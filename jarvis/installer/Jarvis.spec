# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller 6.x specification for Project Jarvis standalone Windows executable.

Build via:
    .\\scripts\\build.ps1
or directly:
    py -m PyInstaller --noconfirm --clean --distpath release/dist --workpath build/pyinstaller installer/Jarvis.spec
"""
from __future__ import annotations

from pathlib import Path

from PyInstaller.utils.hooks import collect_data_files, collect_submodules

REPO_ROOT = Path(SPECPATH).resolve().parent
SRC_DIR = REPO_ROOT / "src"

datas = [
    # Enterprise dashboard static assets (served by jarvis.ui.server)
    (str(SRC_DIR / "jarvis" / "ui" / "static"), "jarvis/ui/static"),
    # Standalone Hermes child worker entry script (invoked by Hermes's own Python interpreter)
    (str(SRC_DIR / "jarvis" / "ai" / "hermes_worker_entry.py"), "jarvis/ai"),
    # Simulation mode sample datasets (EN/FA emails, Jira, calendar, SQL datasets)
    (str(REPO_ROOT / "samples"), "samples"),
    # Outlook Ribbon XML metadata for diagnostics/packaging reference
    (str(REPO_ROOT / "adapters" / "outlook_addin" / "JarvisRibbon.xml"), "adapters/outlook_addin"),
]

# Bundle IANA timezone database (Asia/Tehran) and CA roots cleanly into frozen executable
datas += collect_data_files("tzdata")
datas += collect_data_files("certifi")

hiddenimports = [
    "sqlite3",
    "_sqlite3",
    "zoneinfo",
    "tzdata",
    "jdatetime",
    "requests",
    "urllib3",
    "charset_normalizer",
    "certifi",
    "idna",
    "jarvis.ai.hermes_worker_entry",
    # pywin32 modules for Named Pipe DACL, DPAPI ACLs, Outlook COM, and Win32 System Tray
    "pywintypes",
    "pythoncom",
    "win32api",
    "win32com",
    "win32com.client",
    "win32com.storagecon",
    "adapters.outlook.msg_builder",
    "win32con",
    "win32event",
    "win32file",
    "win32gui",
    "win32pipe",
    "win32security",
    "winerror",
    "ntsecuritycon",
]

hiddenimports += collect_submodules("jarvis")
hiddenimports += collect_submodules("adapters")
hiddenimports += collect_submodules("simulation")
hiddenimports += collect_submodules("tzdata")

a = Analysis(
    [str(SRC_DIR / "jarvis" / "__main__.py")],
    pathex=[str(SRC_DIR), str(REPO_ROOT)],
    binaries=[],
    datas=datas,
    hiddenimports=sorted(set(hiddenimports)),
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        "tkinter",
        "unittest",
        "pytest",
        "IPython",
        "matplotlib",
        "numpy",
        "scipy",
        "pandas",
    ],
    noarchive=False,
    optimize=0,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="Jarvis",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="Jarvis",
)
