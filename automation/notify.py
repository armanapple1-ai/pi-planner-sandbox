"""Windows notifications for the automation runner.

show() puts a tray balloon up (Windows 10/11 shows it as a notification). Clicking it opens the PI Planner
menu with the given arguments; if the balloon cannot be shown at all, the menu is opened directly so the
message is not lost. Needs pywin32 (present in the bundled runtime).
"""
from __future__ import annotations

import shutil
import subprocess
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MENU = ROOT / 'desktop' / 'pi-planner-menu.pyw'
ICON = ROOT / 'desktop' / 'pi-planner.ico'
WAIT_SECONDS = 30
_CLASS_NAME = 'PIPlannerAutomationNotify'

# Detached, so the menu outlives this short-lived runner process.
_DETACHED = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP


def menu_command(open_args):
    """pyw -3 -B <menu> <args>, or pythonw on PATH; None when neither is found."""
    pyw = shutil.which('pyw')
    if pyw:
        return [pyw, '-3', '-B', str(MENU)] + list(open_args)
    pythonw = shutil.which('pythonw')
    if pythonw:
        return [pythonw, '-B', str(MENU)] + list(open_args)
    return None


def open_menu(open_args):
    command = menu_command(open_args)
    if command is None:
        return False
    try:
        subprocess.Popen(command, cwd=str(ROOT), close_fds=True, creationflags=_DETACHED,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        return False
    return True


def _balloon(title, text, wait=WAIT_SECONDS):
    """Show the balloon and pump messages up to `wait` seconds. True when the user clicked it."""
    import win32api
    import win32con
    import win32gui

    wm_tray = win32con.WM_USER + 20
    nin_balloon_user_click = win32con.WM_USER + 5
    nif_info = getattr(win32gui, 'NIF_INFO', 0x10)
    niif_info = getattr(win32gui, 'NIIF_INFO', 0x1)
    clicked = []

    def on_tray(hwnd, msg, wparam, lparam):
        if lparam == nin_balloon_user_click:
            clicked.append(True)
        return 0

    hinst = win32api.GetModuleHandle(None)
    wc = win32gui.WNDCLASS()
    wc.hInstance = hinst
    wc.lpszClassName = _CLASS_NAME
    wc.lpfnWndProc = {wm_tray: on_tray}
    registered = False
    try:
        win32gui.RegisterClass(wc)
        registered = True
    except win32gui.error:
        pass  # already registered in this process
    hwnd = win32gui.CreateWindow(_CLASS_NAME, 'PI Planner', 0, 0, 0, 0, 0, 0, 0, hinst, None)
    added = False
    try:
        try:
            hicon = win32gui.LoadImage(hinst, str(ICON), win32con.IMAGE_ICON, 0, 0,
                                       win32con.LR_LOADFROMFILE | win32con.LR_DEFAULTSIZE)
        except Exception:
            hicon = win32gui.LoadIcon(0, win32con.IDI_APPLICATION)
        flags = win32gui.NIF_ICON | win32gui.NIF_MESSAGE | win32gui.NIF_TIP
        win32gui.Shell_NotifyIcon(win32gui.NIM_ADD, (hwnd, 0, flags, wm_tray, hicon, 'PI Planner'))
        added = True
        win32gui.Shell_NotifyIcon(win32gui.NIM_MODIFY, (
            hwnd, 0, flags | nif_info, wm_tray, hicon, 'PI Planner',
            str(text)[:255], 10000, str(title)[:63], niif_info))
        deadline = time.monotonic() + wait
        while time.monotonic() < deadline and not clicked:
            win32gui.PumpWaitingMessages()
            time.sleep(0.1)
    finally:
        if added:
            try:
                win32gui.Shell_NotifyIcon(win32gui.NIM_DELETE, (hwnd, 0))
            except Exception:
                pass
        try:
            win32gui.DestroyWindow(hwnd)
        except Exception:
            pass
        if registered:
            try:
                win32gui.UnregisterClass(_CLASS_NAME, hinst)
            except Exception:
                pass
    return bool(clicked)


def show(title: str, text: str, open_args: list) -> None:
    """Show a notification; a click opens the menu with open_args. Never raises."""
    try:
        clicked = _balloon(title, text)
    except Exception:
        open_menu(open_args)
        return
    if clicked:
        open_menu(open_args)
