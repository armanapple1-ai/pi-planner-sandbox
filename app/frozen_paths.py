"""File paths that keep working inside a PyInstaller one-file package.

PyInstaller loads bundled modules from its PYZ archive, so a module's __file__ can point
inside the archive, where sibling data files (web/, *.json) do not exist. The desktop
build extracts those data files to <sys._MEIPASS>/app; app_root() and data_file() read
them there, and behave exactly as before when not frozen.
"""
import sys
from pathlib import Path


def app_root():
    """The folder holding the app's data files: app/ normally, <bundle>/app when frozen."""
    if getattr(sys, 'frozen', False):
        bundle = Path(getattr(sys, '_MEIPASS', Path(sys.executable).resolve().parent))
        return bundle / 'app'
    return Path(__file__).resolve().parent


def data_file(name):
    """app_root() / name."""
    return app_root() / name
