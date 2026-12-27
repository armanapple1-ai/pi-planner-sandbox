"""PI Planner 5.1 start menu window.

Start PI Planner 5.bat opens this window instead of its text menu. A choice runs in the
background without a command window: this window turns into its status panel, with the
choice's messages, its address, Open / Stop buttons and, when a script asks a question
(setup's "Connection number"), a box to answer it.

Everything a choice starts belongs to this window. Stop sends Ctrl+C, so servers shut down
the way they do in a console (after 10 seconds they are ended); closing the window asks
first and then stops them; and a Windows job object ends them even if this window is killed,
so no server is ever left running unseen. Only one menu window runs per folder: starting it
again brings the open one to the front.

The commands are the same as the sections of Start PI Planner 5.bat (keep command() in step
with them). Standard library only (tkinter, ctypes); no PowerShell. Without tkinter, the
.bat's text menu opens in a console instead.

Choice 6, Automation scripts, opens a screen for the remote lists and the on-call list: what is
scheduled, what waits for your approval, Run now, Schedule and the history. Run now shows the
runner's messages in this window (automation/run.py, on the runtime bundled in automation/runtime).

Keys in the menu: 1-6 pick a choice, arrows move, Enter or Space runs the focused one, Esc
closes the window.

Usage:
    pyw desktop/pi-planner-menu.pyw ["path\\to\\Start PI Planner 5.bat"] [--automation [--run <run id>]]
"""
import codecs
import ctypes
import hashlib
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import tempfile
import webbrowser
from datetime import datetime, timedelta
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HERE = Path(__file__).resolve().parent
APP = ROOT / 'app'
DEFAULT_STARTER = ROOT / ('Start PI Planner.bat' if (ROOT / 'Start PI Planner.bat').is_file() else 'Start PI Planner 5.bat')
AUTOMATION = ROOT / 'automation'
RUNTIME_PYTHON = AUTOMATION / 'runtime' / 'python' / 'python.exe'
if str(AUTOMATION) not in sys.path:
    sys.path.insert(0, str(AUTOMATION))
import automation_core as core  # noqa: E402
import schedules  # noqa: E402
TITLE = 'PI Planner 5.1'
STOP_GRACE_SECONDS = 10
MAX_LOG_LINES = 5000


def version_text(root=ROOT):
    """'Version 1.31.0 · 18 Nov 2026 · Name', plus how many unreleased changes this folder has."""
    import json
    try:
        release = json.loads((root / 'app' / 'release.json').read_text(encoding='utf-8'))
        version = 'Version ' + str(release['version'])
    except (OSError, ValueError, KeyError, TypeError):
        return 'Version unknown (app/release.json is missing or unreadable)'
    parts = [version]
    try:
        import datetime
        parts.append(datetime.date.fromisoformat(release['releaseDate']).strftime('%d %b %Y').lstrip('0'))
    except (KeyError, TypeError, ValueError):
        pass
    if release.get('name'): parts.append(str(release['name']))
    try:
        unreleased = (root / 'changelog' / 'unreleased.md').read_text(encoding='utf-8')
        count = sum(1 for line in unreleased.splitlines() if line.startswith('## '))
    except OSError:
        count = 0
    text = '  ·  '.join(parts)
    if count: text += f'\n+ {count} unreleased change{"s" if count != 1 else ""} since this version'
    return text


def command_line(starter, action):
    """The command that runs `starter` with `action` through cmd. /s strips only the outer
    quotes, so a starter path with spaces or brackets stays one argument."""
    comspec = os.environ.get('COMSPEC') or 'cmd.exe'
    return f'"{comspec}" /d /s /c ""{starter}" {action}"'


def launch(starter, action):
    """Run the .bat in a new console window (used only for the text menu fallback)."""
    subprocess.Popen(
        command_line(starter, action),
        cwd=str(Path(starter).parent),
        creationflags=getattr(subprocess, 'CREATE_NEW_CONSOLE', 0),
        close_fds=True,
    )


try:
    import tkinter as tk
    import tkinter.font as tkfont
    from tkinter import messagebox
except ImportError:
    # This Python has no tkinter: show the starter's text menu in a console instead.
    if __name__ == '__main__':
        launch(Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_STARTER, 'menu')
        sys.exit(0)
    raise


# ---- The choices -----------------------------------------------------------------------
# kind: 'server' keeps running until stopped; 'task' finishes by itself.
CHOICES = {
    'local': dict(key='1', title='PI Planner 5.1', glyph='', kind='server',
                  description='Run on this PC and open it in your browser', stop='Stop PI Planner 5.1'),
    'desktop': dict(key='2', title='PI Planner 5 Desktop', glyph='', kind='server',
                    description='Run on this PC in its own window', stop='Stop PI Planner 5.1'),
    'shared-start': dict(key='3', title='Shared website: start', glyph='', kind='server',
                         description='Host PI Planner 5.1 for colleagues on this PC', stop='Stop the shared website'),
    'shared-setup': dict(key='4', title='Shared website: set up', glyph='', kind='task',
                         description='First-time setup on the PC that hosts it', stop='Cancel setup'),
    'shared-stop': dict(key='5', title='Shared website: stop', glyph='', kind='task',
                        description='Stop the shared website on this PC', stop='Cancel'),
    # Opens the Automation screen (remote lists and on-call list); it starts nothing by itself.
    'automation': dict(key='6', title='Automation scripts', glyph='', kind='task',
                       description='Remote lists and on-call list · run now or on a schedule', stop='Cancel'),
}
GROUPS = [
    ('On this PC', ['desktop']),
    ('Shared website for colleagues (HTTPS)', ['shared-start', 'shared-setup', 'shared-stop']),
    ('Automation', ['automation']),
]
HOSTING_ACTIONS = {'shared-start': 'start', 'shared-setup': 'setup', 'shared-stop': 'stop'}
# The pseudo choice the run panel shows for runner commands and saved run logs.
RUNNER = dict(key='', title='Automation scripts', glyph='', kind='task', description='', stop='Cancel')
SENDING_TEXT = 'Sending - please wait…'

# What the scripts print, read to show the address and the status.
ADDRESS = {
    'local': re.compile(r'PI Planner: (https?://\S+)'),
    'desktop': re.compile(r'(?:PI Planner is ready at|already running at) (https?://\S+)'),
    'shared-start': re.compile(r"(?:Colleagues' address:|PI Planner shared server:|already running:) (https?://\S+)"),
}
RUNNING = {
    'local': re.compile(r'^PI Planner: https?://'),
    'desktop': re.compile(r'^Opening (?:the native PI Planner window|PI Planner in)'),
    'shared-start': re.compile(r'^PI Planner shared server: '),
}
OWN_WINDOW = re.compile(r'^Opening (?:the native PI Planner window|PI Planner in an Edge app window)')
# Console instructions that do not apply here, replaced by what to do in this window.
CONSOLE_HINTS = {
    'Open the address above in your browser. Keep this window open; press Ctrl+C to stop.':
        'Keep the PI Planner 5.1 window open while you use it; its Stop button ends the server.',
    'Keep this CMD window open and this PC awake. Ctrl+C stops the server.':
        'Keep the PI Planner 5.1 window open and this PC awake; its Stop button ends the shared website.',
    'Opening PI Planner in your default browser. Close the browser window, or press Ctrl+C here to stop.':
        'Opening PI Planner in your default browser. Use Stop in the PI Planner 5.1 window to end it.',
}


def runner_command(args):
    """The command that runs automation/run.py with `args` on the bundled runtime."""
    return [str(RUNTIME_PYTHON), '-B', str(AUTOMATION / 'run.py'), *args]


def console_python():
    """python.exe beside the pythonw.exe running this window: a console program, so its
    output can be read and Ctrl+C reaches it, but started without a window."""
    exe = Path(sys.executable)
    if exe.name.lower() == 'pythonw.exe' and exe.with_name('python.exe').is_file():
        return str(exe.with_name('python.exe'))
    return str(exe)


def command(action, python=None):
    """(arguments, folder, extra environment) for a choice: the same commands as the
    sections of Start PI Planner 5.bat."""
    python = python or console_python()
    if action == 'local':
        # open-local.py reuses a running PI Planner 5 Desktop server, else starts app/server.py.
        return ([python, '-B', str(ROOT / 'desktop' / 'open-local.py')], ROOT,
                {'PI_PLANNER_DB': os.environ.get('PI_PLANNER_DB') or str(APP / 'planner.sqlite3')})
    if action == 'desktop':
        return [python, '-B', str(ROOT / 'desktop' / 'pi-planner-desktop.py')], ROOT, {}
    script = ROOT / 'deploy' / 'windows' / 'local_hosting.py'
    return [python, '-B', str(script), HOSTING_ACTIONS[action]], ROOT, {}


# ---- Windows plumbing (ctypes) ---------------------------------------------------------
if sys.platform == 'win32':
    from ctypes import wintypes

    _k32 = ctypes.WinDLL('kernel32', use_last_error=True)
    _user32 = ctypes.WinDLL('user32', use_last_error=True)
    _k32.CreateJobObjectW.restype = wintypes.HANDLE
    _k32.CreateJobObjectW.argtypes = (ctypes.c_void_p, wintypes.LPCWSTR)
    _k32.SetInformationJobObject.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)
    _k32.OpenProcess.restype = wintypes.HANDLE
    _k32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    _k32.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
    _k32.TerminateJobObject.argtypes = (wintypes.HANDLE, wintypes.UINT)
    _k32.CloseHandle.argtypes = (wintypes.HANDLE,)
    _k32.AttachConsole.argtypes = (wintypes.DWORD,)
    _k32.GenerateConsoleCtrlEvent.argtypes = (wintypes.DWORD, wintypes.DWORD)
    _k32.SetConsoleCtrlHandler.argtypes = (ctypes.c_void_p, wintypes.BOOL)
    _k32.CreateMutexW.restype = wintypes.HANDLE
    _k32.CreateMutexW.argtypes = (ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR)
    _user32.FindWindowW.restype = wintypes.HWND
    _user32.FindWindowW.argtypes = (wintypes.LPCWSTR, wintypes.LPCWSTR)
    _user32.IsWindowVisible.argtypes = (wintypes.HWND,)
    _user32.ShowWindow.argtypes = (wintypes.HWND, ctypes.c_int)
    _user32.SetForegroundWindow.argtypes = (wintypes.HWND,)

    class _IoCounters(ctypes.Structure):
        _fields_ = [(name, ctypes.c_ulonglong) for name in (
            'ReadOperationCount', 'WriteOperationCount', 'OtherOperationCount',
            'ReadTransferCount', 'WriteTransferCount', 'OtherTransferCount')]

    class _BasicLimits(ctypes.Structure):
        _fields_ = [('PerProcessUserTimeLimit', ctypes.c_int64), ('PerJobUserTimeLimit', ctypes.c_int64),
                    ('LimitFlags', wintypes.DWORD), ('MinimumWorkingSetSize', ctypes.c_size_t),
                    ('MaximumWorkingSetSize', ctypes.c_size_t), ('ActiveProcessLimit', wintypes.DWORD),
                    ('Affinity', ctypes.c_size_t), ('PriorityClass', wintypes.DWORD),
                    ('SchedulingClass', wintypes.DWORD)]

    class _ExtendedLimits(ctypes.Structure):
        _fields_ = [('BasicLimitInformation', _BasicLimits), ('IoInfo', _IoCounters),
                    ('ProcessMemoryLimit', ctypes.c_size_t), ('JobMemoryLimit', ctypes.c_size_t),
                    ('PeakProcessMemoryUsed', ctypes.c_size_t), ('PeakJobMemoryUsed', ctypes.c_size_t)]
else:
    _k32 = _user32 = None


class Job:
    """A Windows job object that ends every process in it when its last handle closes, so
    whatever a choice started cannot outlive this window, even if it is killed."""

    def __init__(self, pid):
        self.handle = None
        if not _k32:
            return
        handle = _k32.CreateJobObjectW(None, None)
        if not handle:
            return
        limits = _ExtendedLimits()
        limits.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        process = _k32.OpenProcess(0x0100 | 0x0001, False, pid)  # PROCESS_SET_QUOTA | PROCESS_TERMINATE
        ok = bool(process) and _k32.SetInformationJobObject(handle, 9, ctypes.byref(limits), ctypes.sizeof(limits))
        ok = ok and _k32.AssignProcessToJobObject(handle, process)
        if process:
            _k32.CloseHandle(process)
        if ok:
            self.handle = handle
        else:
            _k32.CloseHandle(handle)

    def terminate(self):
        """End every process still in the job (what a choice left behind)."""
        if self.handle:
            _k32.TerminateJobObject(self.handle, 1)

    def close(self):
        if self.handle:
            _k32.CloseHandle(self.handle)
            self.handle = None


def ignore_ctrl_c(ignore):
    """This window ignores Ctrl+C (it only borrows a choice's console to send it); its
    children must not inherit that, so it is lifted while one is started."""
    if _k32:
        _k32.SetConsoleCtrlHandler(None, bool(ignore))


def send_ctrl_c(pid):
    """Press Ctrl+C in the hidden console of process `pid`, as in its command window."""
    if not _k32:
        return False
    ignore_ctrl_c(True)  # the Ctrl+C reaches this process too while it is attached
    _k32.FreeConsole()
    if not _k32.AttachConsole(pid):
        return False
    try:
        return bool(_k32.GenerateConsoleCtrlEvent(0, 0))  # CTRL_C_EVENT to the whole console
    finally:
        _k32.FreeConsole()


class Child:
    """One choice running without a window. Its output (stdout and stderr) arrives on
    `output` as text; None marks the end."""

    def __init__(self, action, command=None):
        self.action = action
        self.explicit_command = command  # (arguments, folder, extra environment) instead of command(action)
        self.output = queue.Queue()
        self.process = None
        self.job = None
        self.stop_requested = False
        self.forced = False

    def start(self):
        args, cwd, extra = self.explicit_command or command(self.action)
        env = {**os.environ, **extra, 'PYTHONUNBUFFERED': '1', 'PYTHONIOENCODING': 'utf-8'}
        ignore_ctrl_c(False)
        try:
            self.process = subprocess.Popen(
                args, cwd=str(cwd), env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        finally:
            ignore_ctrl_c(True)
        self.job = Job(self.process.pid)
        threading.Thread(target=self._read, name='choice-output', daemon=True).start()

    def _read(self):
        decoder = codecs.getincrementaldecoder('utf-8')('replace')
        try:
            while True:
                chunk = self.process.stdout.read1(4096)
                if not chunk:
                    break
                self.output.put(decoder.decode(chunk))
            self.output.put(decoder.decode(b'', final=True))
        except (OSError, ValueError):
            pass
        self.output.put(None)

    def running(self):
        return self.process is not None and self.process.poll() is None

    def answer(self, text):
        try:
            self.process.stdin.write((text + '\n').encode('utf-8'))
            self.process.stdin.flush()
            return True
        except (OSError, ValueError):
            return False

    def request_stop(self):
        self.stop_requested = True
        sent = send_ctrl_c(self.process.pid)
        try:
            # A script waiting at a question does not see Ctrl+C while it reads a pipe;
            # the end of its input stops it instead.
            self.process.stdin.close()
        except OSError:
            pass
        return sent

    def kill(self):
        self.forced = True
        if self.job and self.job.handle:
            self.job.terminate()
        else:
            self.process.kill()

    def finish(self):
        """After the choice ended: end anything it left behind and let go of the job."""
        if self.job:
            self.job.terminate()
            self.job.close()


# ---- Look -------------------------------------------------------------------------------
BG = '#FFFFFF'
PANEL = '#F3F3F3'
TEXT = '#1B1B1B'
MUTED = '#5C5C5C'
ACCENT = '#0F6CBD'
ACCENT_DARK = '#115EA3'
HOVER = '#EEF4FB'
HOVER_EDGE = '#C7DCF2'
PRESSED = '#DCE9F7'
KEY_BG = '#EDEDED'
LOG_BG = '#FAFAFA'
EDGE = '#E0E0E0'
GOOD = '#0E7A0D'
BAD = '#C42B1C'
WARN = '#9A6700'
BANNER = '#FFF4CE'


def prepare_process():
    """Sharp text on scaled displays and the planner's own taskbar icon (not Python's)."""
    if sys.platform != 'win32':
        return
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(1)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass
    try:
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID('PIPlanner5.StartMenu')
    except Exception:
        pass


class CommandLink(tk.Frame):
    """A Windows-style command link: icon, title, description and its number key."""

    def __init__(self, master, menu, key, title, description, glyph, command, badge=None):
        super().__init__(master, bg=BG, cursor='hand2', takefocus=1,
                         highlightthickness=menu.px(1), highlightbackground=BG, highlightcolor=ACCENT)
        self.command = command
        self.hovered = False
        self.pressed = False
        pad = menu.px(12)
        self.icon = tk.Label(self, text=glyph if menu.icon_font else key, bg=BG, fg=ACCENT,
                             font=menu.icon_font or menu.title_font, width=2, anchor='center')
        self.icon.grid(row=0, column=0, rowspan=2, padx=(pad, menu.px(10)), pady=pad, sticky='ns')
        self.title = tk.Label(self, text=title, bg=BG, fg=TEXT, font=menu.title_font, anchor='w')
        self.title.grid(row=0, column=1, sticky='sw', pady=(menu.px(4), 0))
        self.description = tk.Label(self, text=description, bg=BG, fg=MUTED, font=menu.body_font, anchor='w')
        self.description.grid(row=1, column=1, sticky='nw', pady=(0, menu.px(4)))
        self.badge = None
        if badge:
            self.badge = tk.Label(self, text=badge, bg=WARN, fg='#FFFFFF', font=menu.small_font,
                                  padx=menu.px(8), pady=0)
            self.badge.grid(row=0, column=2, rowspan=2, padx=(0, menu.px(6)))
        self.key = tk.Label(self, text=key, bg=KEY_BG, fg=MUTED, font=menu.small_font,
                            padx=menu.px(6), pady=0)
        self.key.grid(row=0, column=3, rowspan=2, padx=pad)
        self.columnconfigure(1, weight=1)
        self.parts = [self, self.icon, self.title, self.description]
        for part in self.parts + [self.key] + ([self.badge] if self.badge else []):
            part.bind('<Enter>', self.on_enter)
            part.bind('<Leave>', self.on_leave)
            part.bind('<ButtonPress-1>', self.on_press)
            part.bind('<ButtonRelease-1>', self.on_release)
        for sequence in ('<Return>', '<KP_Enter>', '<space>'):
            self.bind(sequence, lambda _event: self.command())
        self.bind('<FocusIn>', lambda _event: self.paint())
        self.bind('<FocusOut>', lambda _event: self.paint())

    def paint(self):
        colour = PRESSED if self.pressed else HOVER if self.hovered else BG
        for part in self.parts:
            part.configure(bg=colour)
        edge = ACCENT if self.focus_get() is self else HOVER_EDGE if self.hovered else BG
        self.configure(highlightbackground=edge)

    def pointer_inside(self):
        x, y = self.winfo_pointerxy()
        return (self.winfo_rootx() <= x < self.winfo_rootx() + self.winfo_width()
                and self.winfo_rooty() <= y < self.winfo_rooty() + self.winfo_height())

    def on_enter(self, _event):
        self.hovered = True
        self.paint()

    def on_leave(self, _event):
        self.hovered = self.pointer_inside()
        self.pressed = self.pressed and self.hovered
        self.paint()

    def on_press(self, _event):
        self.pressed = True
        self.focus_set()
        self.paint()

    def on_release(self, _event):
        run = self.pressed and self.pointer_inside()
        self.pressed = False
        self.paint()
        if run:
            self.command()


class StartMenu:
    """The menu, and while a choice runs, its status panel."""

    def __init__(self, root, starter=DEFAULT_STARTER, child_factory=Child, open_url=None,
                 state=None, now=datetime.now, runtime_python=None):
        self.root = root
        self.state_path = Path(state) if state else None
        self.now = now
        self.runtime_python = Path(runtime_python) if runtime_python else RUNTIME_PYTHON
        self.task_installed = lambda script: schedules.installed(ROOT, script)
        self.current_choice = None
        self.on_done = None
        self.automation_job = None
        self.automation_refresh_job = None
        self.automation_badge = None
        self.automation_rows = {}
        self.banners = []
        self.banner_buttons = {}
        self.history_rows = []
        self.run_buttons = {}
        self.schedule_buttons = {}
        self.automation_note = None
        self.automation_error = None
        self.schedule_window = None
        self.starter = Path(starter)
        self.child_factory = child_factory
        self.open_url = open_url or open_in_browser
        self.scale = max(1.0, root.winfo_fpixels('1i') / 96.0)
        families = set(tkfont.families(root))
        ui = 'Segoe UI' if 'Segoe UI' in families else 'TkDefaultFont'
        semibold = 'Segoe UI Semibold' if 'Segoe UI Semibold' in families else ui
        icons = next((name for name in ('Segoe Fluent Icons', 'Segoe MDL2 Assets') if name in families), None)
        mono = next((name for name in ('Cascadia Mono', 'Consolas') if name in families), 'TkFixedFont')
        self.heading_font = tkfont.Font(root, family=semibold, size=17)
        self.title_font = tkfont.Font(root, family=semibold, size=11)
        self.body_font = tkfont.Font(root, family=ui, size=10)
        self.small_font = tkfont.Font(root, family=ui, size=9)
        self.group_font = tkfont.Font(root, family=semibold, size=9)
        self.log_font = tkfont.Font(root, family=mono, size=9)
        self.icon_font = tkfont.Font(root, family=icons, size=16) if icons else None
        self.logo = None
        self.frame = None
        self.view = None
        self.links = []
        self.child = None
        self.close_when_stopped = False
        self.build_window()
        try:
            core.prune_runs(self.get_state(), self.now())
        except OSError:
            pass
        self.show_menu()

    def px(self, value):
        return max(1, round(value * self.scale))

    # ---- Window and shared parts -------------------------------------------------------
    def build_window(self):
        root = self.root
        root.title(TITLE)
        root.configure(bg=BG)
        icon = HERE / 'pi-planner.ico'
        if icon.exists():
            try:
                root.iconbitmap(default=str(icon))
            except tk.TclError:
                pass
        logo = HERE / 'pi-planner.png'
        if logo.exists():
            try:
                image = tk.PhotoImage(master=root, file=str(logo))
                factor = max(1, round(image.width() / self.px(44)))
                self.logo = image.subsample(factor, factor)
            except tk.TclError:
                self.logo = None
        root.protocol('WM_DELETE_WINDOW', self.request_close)
        root.bind('<Escape>', lambda _event: self.on_escape())
        root.bind('<Down>', lambda _event: self.move_focus(1))
        root.bind('<Up>', lambda _event: self.move_focus(-1))
        for action, choice in CHOICES.items():
            for sequence in (f'<Key-{choice["key"]}>', f'<Key-KP_{choice["key"]}>'):
                root.bind(sequence, lambda event, action=action: self.on_number_key(event, action))

    def get_state(self):
        if self.state_path is None:
            self.state_path = core.state_dir(ROOT)
        return self.state_path

    def new_view(self, view):
        if self.automation_refresh_job is not None:
            self.root.after_cancel(self.automation_refresh_job)
            self.automation_refresh_job = None
        self.automation_badge = None
        if self.frame is not None:
            self.frame.destroy()
        self.links = []
        self.view = view
        self.frame = tk.Frame(self.root, bg=BG)
        self.frame.pack(fill='both', expand=True)
        return self.frame

    def header(self, parent, heading, subheading):
        header = tk.Frame(parent, bg=BG)
        header.pack(fill='x', padx=self.px(24), pady=(self.px(22), self.px(6)))
        if self.logo is not None:
            tk.Label(header, image=self.logo, bg=BG).pack(side='left', padx=(0, self.px(14)))
        text = tk.Frame(header, bg=BG)
        text.pack(side='left', fill='x', expand=True)
        tk.Label(text, text=heading, bg=BG, fg=TEXT, font=self.heading_font, anchor='w').pack(anchor='w')
        sub = tk.Label(text, text=subheading, bg=BG, fg=MUTED, font=self.body_font, anchor='w',
                       justify='left', wraplength=self.px(520))
        sub.pack(anchor='w', fill='x')
        return sub

    def button(self, parent, text, command, primary=False):
        options = dict(bg=ACCENT, fg='#FFFFFF', activebackground=ACCENT_DARK, activeforeground='#FFFFFF',
                       relief='flat', bd=0) if primary else dict(
                       bg=BG, fg=TEXT, activebackground=HOVER, activeforeground=TEXT, relief='solid', bd=1)
        return tk.Button(parent, text=text, command=command, font=self.body_font, cursor='hand2',
                         padx=self.px(14), pady=self.px(4), highlightthickness=0, **options)

    def footer(self, parent, note):
        footer = tk.Frame(parent, bg=PANEL)
        footer.pack(fill='x', side='bottom')
        tk.Frame(footer, bg='#E5E5E5', height=1).pack(fill='x', side='top')
        buttons = tk.Frame(footer, bg=PANEL)
        buttons.pack(side='right', padx=self.px(24), pady=self.px(14))
        label = tk.Label(footer, text=note, bg=PANEL, fg=MUTED, font=self.small_font, justify='left', anchor='w',
                         wraplength=self.px(400))
        label.pack(side='left', padx=self.px(24), pady=self.px(14))
        return label, buttons

    def fit(self):
        """Let the window take the size the current view asks for."""
        self.root.update_idletasks()
        self.root.geometry('')

    # ---- Menu ----------------------------------------------------------------------------
    def show_menu(self):
        frame = self.new_view('menu')
        self.root.resizable(False, False)
        self.root.minsize(self.px(500), 0)
        self.header(frame, TITLE, 'Use the planner on this PC or host it for colleagues.')
        self.version_label, _ = self.footer(frame, version_text())
        body = tk.Frame(frame, bg=BG)
        body.pack(fill='x', padx=self.px(24), pady=(self.px(8), self.px(18)))

        hero = tk.Frame(body, bg='#183554')
        hero.pack(fill='x', pady=(0, self.px(10)))
        quick = self.button(hero, 'Quick Start', lambda: self.run('local'), primary=True)
        quick.pack(side='right', padx=self.px(14), pady=self.px(12))
        for sequence in ('<Return>', '<KP_Enter>'):
            quick.bind(sequence, lambda _event: quick.invoke())
        tk.Label(hero, text='Open in your browser', bg='#183554', fg='white',
                 font=self.title_font).pack(anchor='w', padx=self.px(14), pady=(self.px(9), 0))
        tk.Label(hero, text='Local to this PC  ·  Shortcut 1', bg='#183554', fg='#CADCEF',
                 font=self.small_font).pack(anchor='w', padx=self.px(14), pady=(0, self.px(9)))
        self.links.append(quick)
        for group, actions in GROUPS:
            card = tk.Frame(body, bg=BG, highlightbackground='#C4D3E1', highlightthickness=1)
            card.pack(fill='x', pady=self.px(4))
            tk.Label(card, text=group, bg='#EAF1F7', fg='#284767', font=self.group_font,
                     anchor='w', padx=self.px(12), pady=self.px(4)).pack(fill='x')
            for action in actions:
                choice = CHOICES[action]
                badge = self.waiting_badge() if action == 'automation' else None
                link = CommandLink(card, self, choice['key'], choice['title'], choice['description'],
                                   choice['glyph'], command=lambda action=action: self.run(action), badge=badge)
                if action == 'automation':
                    self.automation_badge = link.badge
                link.pack(fill='x')
                self.links.append(link)
        quick.focus_set()
        self.fit()

    def waiting_badge(self):
        """"N waiting for you" for the runs waiting for approval; None when there are none."""
        try:
            waiting = sum(1 for rec in core.runs(self.get_state(), self.now()) if rec['status'] == 'waiting')
        except (OSError, ValueError):
            return None
        return '%d waiting for you' % waiting if waiting else None

    def on_number_key(self, event, action):
        if self.view == 'menu' and not isinstance(event.widget, tk.Entry):
            self.run(action)

    def on_escape(self):
        if self.view == 'automation':
            self.show_menu()
        elif self.view == 'menu' or not (self.child and self.child.running()):
            self.request_close()

    def move_focus(self, step):
        if self.view != 'menu' or not self.links:
            return
        current = self.root.focus_get()
        index = self.links.index(current) if current in self.links else (-1 if step > 0 else 0)
        self.links[(index + step) % len(self.links)].focus_set()

    # ---- Running a choice ------------------------------------------------------------------
    def run(self, action):
        if self.child is not None:
            return
        if action == 'automation':
            self.show_automation()
            return
        choice = CHOICES[action]
        if choice.get('confirm') and not messagebox.askyesno(
                choice['title'], choice['confirm'], icon='warning', default='no', parent=self.root):
            return
        self.begin(action, choice)

    def reset_run_state(self, action, choice):
        self.action = action
        self.current_choice = choice
        self.url = None
        self.state = 'starting'
        self.opened_browser = False
        self.own_window = False
        self.partial = ''
        self.exit_seen_at = None
        self.output_done = False
        self.stop_deadline = None

    def begin(self, action, choice, command=None, on_done=None):
        """Show the run panel for `choice` and start its child (an explicit command for the runner)."""
        self.reset_run_state(action, choice)
        self.on_done = on_done
        self.show_run(choice)
        child = self.child_factory(action, command) if command else self.child_factory(action)
        try:
            child.start()
        except OSError as error:
            self.child = None
            self.append(f'{choice["title"]} could not be started: {error}\n')
            self.set_state('failed', f'Could not start: {error}')
            return
        self.child = child
        self.set_state('starting')
        self.root.after(100, self.poll)

    def show_run(self, choice):
        frame = self.new_view('run')
        self.root.resizable(True, True)
        self.root.minsize(self.px(560), self.px(420))
        self.status = self.header(frame, choice['title'], 'Starting…')
        self.note, buttons = self.footer(frame, '')
        self.close_button = self.button(buttons, 'Close', self.request_close)
        self.close_button.configure(width=8)
        self.close_button.pack(side='right')
        self.back_button = self.button(buttons, 'Back to Automation' if self.action == 'runner' else 'Back to menu',
                                       self.back_to_menu)
        self.copy_button = self.button(buttons, 'Copy messages', self.copy_messages)
        self.copy_button.pack(side='right', padx=(0, self.px(8)))

        actions = tk.Frame(frame, bg=BG)
        actions.pack(fill='x', padx=self.px(24), pady=(self.px(6), self.px(10)))
        self.open_button = self.button(actions, 'Open in browser' if self.action != 'shared-start' else 'Open address',
                                       self.open_address, primary=True)
        self.copy_address_button = self.button(actions, 'Copy address', self.copy_address)
        self.stop_button = self.button(actions, choice['stop'], self.stop)
        self.actions = actions

        self.answer_row = tk.Frame(frame, bg=BG)
        tk.Label(self.answer_row, text='Answer:', bg=BG, fg=TEXT, font=self.body_font).pack(side='left')
        self.answer_entry = tk.Entry(self.answer_row, font=self.body_font, relief='solid', bd=1, width=24)
        self.answer_entry.pack(side='left', padx=self.px(8), ipady=self.px(2))
        self.answer_entry.bind('<Return>', lambda _event: self.send_answer())
        self.answer_entry.bind('<KP_Enter>', lambda _event: self.send_answer())
        self.button(self.answer_row, 'Send', self.send_answer, primary=True).pack(side='left')
        tk.Label(self.answer_row, text='The messages above ask a question.', bg=BG, fg=MUTED,
                 font=self.small_font).pack(side='left', padx=self.px(10))

        holder = tk.Frame(frame, bg=EDGE, padx=1, pady=1)
        holder.pack(fill='both', expand=True, padx=self.px(24), pady=(0, self.px(14)))
        self.log_holder = holder
        self.log = tk.Text(holder, font=self.log_font, bg=LOG_BG, fg=TEXT, relief='flat', bd=0, wrap='word',
                           width=88, height=16, padx=self.px(10), pady=self.px(8), state='disabled',
                           highlightthickness=0, cursor='arrow')
        scroll = tk.Scrollbar(holder, command=self.log.yview)
        self.log.configure(yscrollcommand=scroll.set)
        scroll.pack(side='right', fill='y')
        self.log.pack(side='left', fill='both', expand=True)
        self.log.mark_set('partial', 'end-1c')
        self.log.mark_gravity('partial', 'left')
        self.fit()

    def set_state(self, state, detail=None):
        self.state = state
        choice = self.current_choice
        server = choice['kind'] == 'server'
        colour = ACCENT
        sending = bool(choice.get('uninterruptible'))
        if sending and state in ('starting', 'running', 'stopping'):
            text = SENDING_TEXT
        elif state == 'starting':
            text = 'Starting…' if server else 'Working…'
        elif state == 'running':
            if self.action == 'local':
                text = f'Running at {self.url}. It opened in your browser.' if self.url else 'Running.'
            elif self.action == 'desktop':
                text = ('Running in its own window. Closing that window stops PI Planner 5.1.' if self.own_window
                        else 'Running. Open it with the address in the messages below.')
            else:
                text = f'Running. Colleagues open {self.url}' if self.url else 'Running.'
        elif state == 'stopping':
            text = 'Stopping…'
        elif state == 'stopped':
            colour = MUTED
            text = detail or 'Stopped.'
        elif state == 'done':
            colour = GOOD
            text = detail or 'Done.'
        else:
            colour = BAD
            text = detail or 'Failed.'
        self.status.configure(text=text, fg=colour)

        alive = state in ('starting', 'running', 'stopping')
        for widget in (self.open_button, self.copy_address_button, self.stop_button):
            widget.pack_forget()
        if alive and self.url and self.action in ('local', 'shared-start'):
            self.open_button.pack(side='left', padx=(0, self.px(8)))
            if self.action == 'shared-start':
                self.copy_address_button.pack(side='left', padx=(0, self.px(8)))
        if alive and not sending:  # an email send is never interrupted: no Cancel while it runs
            self.stop_button.pack(side='left')
            self.stop_button.configure(state='disabled' if state == 'stopping' else 'normal')
        if not alive:
            self.answer_row.pack_forget()
            self.back_button.pack(side='right', padx=(0, self.px(8)), before=self.copy_button)
        notes = {
            'local': 'Closing this window stops PI Planner 5.1. Only one choice runs at a time.',
            'desktop': 'Closing this window also closes PI Planner 5 Desktop.',
            'shared-start': 'Keep this window open and this PC awake while colleagues use the website. '
                            'Closing it stops the shared website.',
            'shared-setup': 'Setup runs without a command window; its questions appear here.',
            'shared-stop': 'Stops the shared website that this PC hosts.',
            'runner': 'The runner works here without a command window. Nothing is sent until you approve it.',
        }
        if alive and sending:
            self.note.configure(text='Sending cannot be cancelled: stopping half way could send some emails '
                                     'twice later. This window can be closed when it has finished.')
        else:
            self.note.configure(text=notes[self.action] if alive else 'Nothing from this choice is running now.')

    def poll(self):
        child = self.child
        if child is None or self.view != 'run':
            return
        while True:
            try:
                text = child.output.get_nowait()
            except queue.Empty:
                break
            if text is None:
                self.output_done = True
                break
            self.append(text)
        if self.stop_deadline and child.running() and time.monotonic() > self.stop_deadline:
            self.stop_deadline = None
            self.append('\n[It did not stop within 10 seconds, so PI Planner 5.1 ended it.]\n')
            child.kill()
        if not child.running():
            if self.exit_seen_at is None:
                self.exit_seen_at = time.monotonic()
            if self.output_done or time.monotonic() - self.exit_seen_at > 1.5:
                self.finished(child)
                return
        self.root.after(100, self.poll)

    def append(self, text):
        """Add output to the log, one line at a time, with console-only hints replaced."""
        text = text.replace('\r\n', '\n').replace('\r', '')
        if not text:
            return
        lines = (self.partial + text).split('\n')
        self.partial = lines.pop()
        log = self.log
        at_bottom = log.yview()[1] >= 0.999
        log.configure(state='normal')
        log.delete('partial', 'end-1c')
        for line in lines:
            log.insert('end-1c', CONSOLE_HINTS.get(line.strip(), line) + '\n')
            self.read_line(line.strip())
        log.mark_set('partial', 'end-1c')
        log.insert('end-1c', self.partial)
        excess = int(log.index('end-1c').split('.')[0]) - MAX_LOG_LINES
        if excess > 0:
            log.delete('1.0', f'{excess + 1}.0')
        log.configure(state='disabled')
        if at_bottom:
            log.see('end')
        asking = (self.action != 'desktop' and bool(self.partial.strip())
                  and self.child is not None and self.child.running())
        if asking and not self.answer_row.winfo_ismapped():
            self.answer_row.pack(fill='x', padx=self.px(24), pady=(0, self.px(10)), before=self.log_holder)
            self.answer_entry.focus_set()
            self.root.deiconify()
        elif not asking and self.answer_row.winfo_ismapped():
            self.answer_row.pack_forget()

    def read_line(self, line):
        pattern = ADDRESS.get(self.action)
        match = pattern.search(line) if pattern else None
        if match:
            self.url = match.group(1).rstrip('.,;)')
        running = RUNNING.get(self.action)
        if self.action == 'desktop' and OWN_WINDOW.search(line):
            self.own_window = True
            self.root.withdraw()
        elif self.action == 'desktop' and line.startswith('Opening PI Planner in your default browser'):
            self.own_window = False
            self.root.deiconify()  # The browser backend needs the launcher's Stop button.
        if running and running.search(line) and self.state == 'starting':
            if self.action == 'local' and self.url and not self.opened_browser:
                self.opened_browser = True
                self.open_url(self.url)
            self.set_state('running')
        elif match and self.state in ('starting', 'running'):
            self.set_state(self.state)

    def finished(self, child):
        code = child.process.returncode
        child.finish()
        self.child = None
        choice = self.current_choice
        if self.close_when_stopped:
            self.root.destroy()
            return
        if child.stop_requested:
            detail = ('Stopped. It was ended because it did not stop by itself.' if child.forced
                      else 'Stopped.' if choice['kind'] == 'server' else 'Cancelled.')
            self.set_state('stopped', detail)
        elif code == 0:
            if self.action == 'desktop' and self.own_window:
                self.root.destroy()  # its window was closed: nothing left to show
                return
            self.set_state('done', 'Stopped.' if choice['kind'] == 'server' and self.state == 'running'
                           else 'Done. The messages below say what happened.')
        else:
            what = 'Stopped with an error' if choice['kind'] == 'server' else 'Failed'
            self.set_state('failed', f'{what} (exit code {code}). The messages below say why; '
                                     'Copy messages puts them on the clipboard.')
            self.root.deiconify()
            self.root.lift()
        if self.on_done is not None and not child.stop_requested:
            done, self.on_done = self.on_done, None
            done(code, self.log.get('1.0', 'end-1c'))

    # ---- Buttons -----------------------------------------------------------------------------
    def stop(self):
        child = self.child
        if child is None or not child.running() or child.stop_requested:
            return
        if self.current_choice.get('uninterruptible'):
            return  # sending: never interrupted (see set_state)
        self.set_state('stopping')
        if child.request_stop():
            self.stop_deadline = time.monotonic() + STOP_GRACE_SECONDS
        else:
            self.append('\n[Ctrl+C could not be sent, so PI Planner 5.1 ended it.]\n')
            child.kill()

    def request_close(self):
        child = self.child
        if child is not None and child.running():
            choice = self.current_choice
            if choice.get('uninterruptible'):
                self.root.deiconify()
                messagebox.showinfo(TITLE, '%s\n\nThe emails are being sent and this cannot be interrupted. '
                                           'Close this window when it has finished.' % SENDING_TEXT,
                                    parent=self.root)
                return
            question = ('Stop it and close this window?' if choice['kind'] == 'server'
                        else 'Cancel it and close this window?')
            self.root.deiconify()
            if not messagebox.askyesno(TITLE, f'{choice["title"]} is still running.\n\n{question}',
                                       icon='warning', parent=self.root):
                return
            self.close_when_stopped = True
            if child.stop_requested:
                return
            self.stop()
            return
        self.root.destroy()

    def back_to_menu(self):
        if self.child is None:
            if self.action == 'runner':
                self.show_automation()
            else:
                self.show_menu()

    def send_answer(self):
        if self.child is None:
            return
        text = self.answer_entry.get()
        if self.child.answer(text):
            self.answer_entry.delete(0, 'end')
            self.append(text + '\n')

    def open_address(self):
        if self.url:
            self.open_url(self.url)

    def copy_address(self):
        if self.url:
            self.root.clipboard_clear()
            self.root.clipboard_append(self.url)

    def copy_messages(self):
        self.root.clipboard_clear()
        self.root.clipboard_append(self.log.get('1.0', 'end-1c'))
        self.copy_button.configure(text='Copied')
        self.root.after(1500, lambda: self.copy_button.winfo_exists() and self.copy_button.configure(text='Copy messages'))

    # ---- Automation screen -------------------------------------------------------------------
    def runtime_ready(self):
        return self.runtime_python.is_file()

    def read_schedules(self):
        """(schedules, error text). A damaged schedules file is reported, never raised."""
        try:
            return schedules.load(self.get_state()), None
        except (OSError, ValueError) as error:
            return {}, f'The schedules file is damaged: {error}'

    def read_runs(self):
        try:
            return core.runs(self.get_state(), self.now())
        except (OSError, ValueError):
            return []

    def show_automation(self):
        if self.child is not None:
            return
        frame = self.new_view('automation')
        self.root.resizable(True, True)
        self.root.minsize(self.px(660), 0)
        records = self.read_runs()
        saved, damaged = self.read_schedules()
        top = tk.Frame(frame, bg=BG)
        top.pack(fill='x', padx=self.px(24), pady=(self.px(12), 0))
        tk.Button(top, text='← Back to menu', command=self.show_menu, relief='flat', bd=0, bg=BG, fg=ACCENT,
                  activebackground=HOVER, activeforeground=ACCENT, font=self.body_font, cursor='hand2',
                  highlightthickness=0).pack(anchor='w')
        self.header(frame, 'Automation scripts', 'Scheduled runs need this PC on and you signed in. '
                                                 'A missed run catches up the same day only.')
        body = tk.Frame(frame, bg=BG)
        body.pack(fill='both', expand=True, padx=self.px(24), pady=(self.px(4), self.px(16)))
        self.automation_error = tk.Label(body, text=damaged or '', bg=BG, fg=BAD, font=self.body_font,
                                         anchor='w', justify='left', wraplength=self.px(620))
        if damaged:
            self.automation_error.pack(fill='x', pady=(0, self.px(6)))
        self.automation_note = tk.Label(body, text='', bg=BG, fg=BAD, font=self.body_font, anchor='w')
        if not self.runtime_ready():
            self.automation_note.configure(text='The automation runtime is missing from this PI Planner folder.')
            self.automation_note.pack(fill='x', pady=(0, self.px(6)))

        self.banners = []
        self.banner_buttons = {}
        for rec in records:
            if rec['status'] == 'waiting':
                self.add_banner(body, rec)

        card = tk.Frame(body, bg=BG, highlightbackground='#C4D3E1', highlightthickness=1)
        card.pack(fill='x', pady=self.px(6))
        tk.Label(card, text='Scripts', bg='#EAF1F7', fg='#284767', font=self.group_font, anchor='w',
                 padx=self.px(12), pady=self.px(4)).pack(fill='x')
        self.automation_rows = {}
        self.run_buttons = {}
        self.schedule_buttons = {}
        ready = 'normal' if self.runtime_ready() else 'disabled'
        for script, info in core.SCRIPTS.items():
            self.add_script_row(card, script, info, saved.get(script), records, ready)

        heading = tk.Frame(body, bg=BG)
        heading.pack(fill='x', pady=(self.px(8), self.px(2)))
        tk.Label(heading, text='History', bg=BG, fg=TEXT, font=self.group_font).pack(side='left')
        tk.Label(heading, text='  ·  click a line to see its messages and emails', bg=BG, fg=MUTED,
                 font=self.small_font).pack(side='left')
        self.add_history(body, records)
        self.automation_refresh_job = self.root.after(30000, self.refresh_automation)
        self.fit()

    def refresh_automation(self):
        self.automation_refresh_job = None
        if self.view == 'automation' and self.child is None:
            self.show_automation()

    def add_banner(self, parent, rec):
        title = core.SCRIPTS.get(rec['script'], {}).get('title', rec['script'])
        count = len(self.plan_of(rec['run_id']).get('emails', []))
        at = parse_iso(rec['prepared_at'])
        text = '%s prepared %d email%s at %s and is waiting for you.' % (
            title, count, '' if count == 1 else 's', at.strftime('%H:%M') if at else '?')
        self.banners.append((rec['run_id'], text))
        box = tk.Frame(parent, bg=BANNER, highlightbackground=WARN, highlightthickness=1)
        box.pack(fill='x', pady=(self.px(4), 0))
        words = tk.Frame(box, bg=BANNER)
        words.pack(side='left', fill='x', expand=True, padx=self.px(10), pady=self.px(6))
        tk.Label(words, text=text, bg=BANNER, fg=TEXT, font=self.body_font, anchor='w', justify='left',
                 wraplength=self.px(470)).pack(anchor='w')
        tk.Label(words, text='Expires at midnight if not approved.', bg=BANNER, fg=MUTED,
                 font=self.small_font, anchor='w').pack(anchor='w')
        review = self.button(box, 'Review and approve', lambda run_id=rec['run_id']: self.open_review(run_id),
                             primary=True)
        review.pack(side='right', padx=self.px(10), pady=self.px(6))
        self.banner_buttons[rec['run_id']] = review

    def plan_of(self, run_id):
        try:
            return core.read_plan(self.get_state() / 'runs' / run_id)
        except (OSError, ValueError):
            return {}

    def describe_script(self, script, schedule, records):
        """(text, tone) of a script row: Next, how it sends, Last."""
        parts = []
        warning = None
        if schedule:
            try:
                upcoming = schedules.next_run(schedule, self.now())
                parts.append('Next: %s' % (when_text(upcoming) if upcoming else 'none left'))
                if script == 'oncall':
                    answers = schedule.get('answers') or {}
                    banks = answers.get('banks')
                    banks = 'all banks' if banks == 'all' else embed_persian('، '.join(banks or []))
                    parts.append('release %s · %s' % (answers.get('release', '?'), banks))
                parts.append('asks before sending' if schedule.get('ask') else 'sends by itself')
                if not self.task_installed(script):
                    warning = 'Schedule not active — open Schedule… and Save'
            except (KeyError, ValueError, TypeError):
                parts = ['Next: the saved schedule cannot be read']
        else:
            parts.append('Not scheduled')
        last = next((rec for rec in records if rec['script'] == script), None)
        tone, last_text = ('muted', 'never run') if last is None else self.result_of(last, with_when=True)
        text = ' · '.join(parts)
        if warning:
            text += ' · ' + warning
        return '%s · Last: %s' % (text, last_text), tone

    def result_of(self, rec, with_when=False):
        """(tone, text) for a run's result."""
        status = rec['status']
        detail = rec.get('detail') or {}
        sent = len(detail.get('sent') or [])
        if status == 'sent':
            tone, text = 'ok', '✓ %d email%s sent' % (sent, '' if sent == 1 else 's')
        elif status == 'failed':
            error = str(detail.get('error') or '').strip().splitlines()
            tone, text = 'bad', '✗ Failed' + (' · ' + error[0][:60] if error else '')
        elif status == 'missed':
            tone, text = 'warn', 'Missed · PC was off'
        elif status in ('waiting', 'prepared'):
            tone, text = 'warn', 'Waiting for approval'
        elif status == 'expired':
            tone, text = 'warn', 'Expired · not approved before midnight'
        elif status == 'cancelled':
            tone, text = 'muted', 'Cancelled'
        elif status == 'sending':
            tone, text = 'warn', 'Sending…'
        else:
            tone, text = 'muted', str(status)
        if with_when:
            text = '%s %s' % (when_text(parse_iso(rec.get('occurrence') or rec['prepared_at'])), text)
        return tone, text

    def add_script_row(self, card, script, info, schedule, records, ready):
        text, tone = self.describe_script(script, schedule, records)
        prefix, _sep, last = text.rpartition('Last: ')
        self.automation_rows[script] = {'text': text, 'tone': tone}
        row = tk.Frame(card, bg=BG)
        row.pack(fill='x')
        tk.Frame(row, bg='#EEEEEE', height=1).pack(fill='x')
        inner = tk.Frame(row, bg=BG)
        inner.pack(fill='x', padx=self.px(10), pady=self.px(8))
        buttons = tk.Frame(inner, bg=BG)
        buttons.pack(side='right')
        schedule_button = self.button(buttons, 'Schedule…', lambda script=script: self.open_schedule(script))
        schedule_button.configure(state=ready)
        schedule_button.pack(side='left', padx=(0, self.px(6)))
        run_button = self.button(buttons, 'Run now', lambda script=script: self.run_now(script), primary=True)
        run_button.configure(state=ready)
        run_button.pack(side='left')
        self.schedule_buttons[script] = schedule_button
        self.run_buttons[script] = run_button
        words = tk.Frame(inner, bg=BG)
        words.pack(side='left', fill='x', expand=True, padx=(0, self.px(14)))
        tk.Label(words, text=info['title'], bg=BG, fg=TEXT, font=self.title_font, anchor='w').pack(anchor='w')
        line = tk.Frame(words, bg=BG)
        line.pack(anchor='w')
        tk.Label(line, text=prefix + 'Last: ', bg=BG, fg=MUTED, font=self.body_font).pack(side='left')
        colour = {'ok': GOOD, 'bad': BAD, 'warn': WARN}.get(tone, MUTED)
        tk.Label(line, text=last, bg=BG, fg=colour, font=self.body_font).pack(side='left')

    def add_history(self, parent, records):
        self.history_rows = []
        holder = tk.Frame(parent, bg=EDGE, padx=1, pady=1)
        holder.pack(fill='both', expand=True)
        box = tk.Text(holder, height=8, bg=BG, fg=TEXT, font=self.body_font, relief='flat', bd=0, wrap='none',
                      padx=self.px(8), pady=self.px(4), cursor='arrow', highlightthickness=0)
        scroll = tk.Scrollbar(holder, command=box.yview)
        box.configure(yscrollcommand=scroll.set)
        scroll.pack(side='right', fill='y')
        box.pack(side='left', fill='both', expand=True)
        for tone, colour in (('ok', GOOD), ('bad', BAD), ('warn', WARN), ('muted', MUTED)):
            box.tag_configure('result-' + tone, foreground=colour)
        for index, rec in enumerate(records[:50]):
            tone, result = self.result_of(rec)
            title = core.SCRIPTS.get(rec['script'], {}).get('title', rec['script'])
            trigger = {'scheduled': 'scheduled', 'run-now': 'run now by you'}.get(rec.get('trigger'), '')
            when = when_text(parse_iso(rec.get('occurrence') or rec['prepared_at']))
            head = ' · '.join(part for part in (when, title, trigger) if part) + ' · '
            tag = 'run%d' % index
            box.insert('end', head, (tag,))
            box.insert('end', result + '\n', (tag, 'result-' + tone))
            box.tag_bind(tag, '<Button-1>', lambda _event, run_id=rec['run_id']: self.open_history(run_id))
            box.tag_bind(tag, '<Enter>', lambda _event, box=box: box.configure(cursor='hand2'))
            box.tag_bind(tag, '<Leave>', lambda _event, box=box: box.configure(cursor='arrow'))
            self.history_rows.append((rec['run_id'], head + result))
        if not records:
            box.insert('end', 'Nothing has run yet.')
        box.configure(state='disabled')

    def open_history(self, run_id):
        """A history line: that run's Review window, read-only unless it is still waiting."""
        return self.open_review(run_id)

    def open_review(self, run_id):
        """The Review window of a run (read-only unless the run is waiting). A run without a readable plan
        falls back to its saved messages."""
        if self.child is not None:
            return None
        rec = next((r for r in self.read_runs() if r['run_id'] == run_id), None)
        try:
            plan = core.read_plan(self.get_state() / 'runs' / run_id)
        except (OSError, ValueError):
            plan = None
        if not isinstance(plan, dict) or not (plan.get('emails') or plan.get('blocked')):
            messagebox.showinfo(TITLE, 'This run has no emails to review.', parent=self.root)
            self.show_run_log(run_id)
            return None
        old = getattr(self, 'review_window', None)
        if old is not None:
            try:
                old.destroy()
            except tk.TclError:
                pass
        self.review_window = ReviewWindow(self, run_id, read_only=(rec is None or rec['status'] != 'waiting'))
        return self.review_window

    def show_run_log(self, run_id):
        """A run's saved messages (log.txt) in the run panel."""
        if self.child is not None:
            return
        rec = next((r for r in self.read_runs() if r['run_id'] == run_id), None)
        title = core.SCRIPTS.get((rec or {}).get('script'), {}).get('title', 'Run')
        self.reset_run_state('runner', dict(RUNNER, title=title))
        self.on_done = None
        self.review_run = run_id
        self.show_run(self.current_choice)
        try:
            text = (self.get_state() / 'runs' / run_id / 'log.txt').read_text(encoding='utf-8', errors='replace')
        except OSError:
            text = 'No messages were saved for this run.'
        self.append(text.rstrip('\n') + '\n')
        self.set_state('done', 'Showing the saved messages of this run.')

    def open_schedule(self, script):
        """The Schedule window for a script, filled in from its saved schedule."""
        if self.child is not None:
            return None
        saved, damaged = self.read_schedules()
        if damaged:
            messagebox.showerror(TITLE, damaged, parent=self.root)
            return None
        self.schedule_window = ScheduleWindow(self, script, saved.get(script))
        return self.schedule_window

    # ---- Run now -----------------------------------------------------------------------------
    def run_now(self, script):
        if self.child is not None:
            return
        args = ['prepare', script]
        answers_file = None
        if script == 'oncall':
            answers = self.ask_oncall_answers()
            if answers is None:
                return
            handle, name = tempfile.mkstemp(prefix='pi-planner-oncall-', suffix='.json')
            with os.fdopen(handle, 'w', encoding='utf-8') as out:
                json.dump(answers, out, ensure_ascii=False)
            answers_file = name
            args += ['--answers', name]
        args += ['--trigger', 'run-now']
        title = core.SCRIPTS[script]['title']
        self.run_runner(args, title, self.after_prepare, cleanup=answers_file)

    def run_runner(self, args, title, on_done=None, cleanup=None):
        """Run automation/run.py with `args` in the run panel; on_done(exit code, messages) afterwards."""
        def done(code, text):
            if cleanup:
                try:
                    os.remove(cleanup)
                except OSError:
                    pass
            if on_done is not None:
                on_done(code, text)
        # `run.py send` must never be interrupted (an email already sent would be recorded as not sent).
        choice = dict(RUNNER, title=title, uninterruptible=bool(args) and args[0] == 'send')
        self.begin('runner', choice, command=(runner_command(args), AUTOMATION, {}), on_done=done)

    def after_prepare(self, code, text):
        if code == 0:
            match = re.search(r'^RUN-ID: (\S+)', text, re.MULTILINE)
            if match:
                self.open_review(match.group(1))
        elif 'Already running' in text:
            self.set_state('failed', 'Already running: wait for it to finish, then try again.')

    def oncall_bank_suggestions(self):
        """Bank names seen in the newest on-call plan."""
        for rec in self.read_runs():
            if rec['script'] != 'oncall':
                continue
            plan = self.plan_of(rec['run_id'])
            names = {str(item.get('group')).strip() for key in ('emails', 'blocked') for item in plan.get(key, [])
                     if isinstance(item, dict) and item.get('group')}
            banks = (plan.get('answers') or {}).get('banks')
            if isinstance(banks, list):
                names.update(str(bank).strip() for bank in banks if str(bank).strip())
            if names:
                return sorted(names)
        return []

    def ask_oncall_answers(self, answers=None):
        """A small dialog with the on-call answers; the answers, or None when cancelled."""
        dialog = tk.Toplevel(self.root)
        dialog.title('On-call / on-site list')
        dialog.configure(bg=BG)
        dialog.transient(self.root)
        form = OncallAnswersForm(dialog, self, answers=answers, suggestions=self.oncall_bank_suggestions())
        form.pack(fill='both', expand=True, padx=self.px(18), pady=(self.px(14), 0))
        result = {}
        message = tk.Label(dialog, text='', bg=BG, fg=BAD, font=self.small_font, justify='left',
                           wraplength=self.px(420), anchor='w')
        message.pack(fill='x', padx=self.px(18))

        def ok():
            errors = form.errors()
            if errors:
                message.configure(text='\n'.join(errors))
                return
            result['answers'] = form.answers()
            dialog.destroy()

        buttons = tk.Frame(dialog, bg=BG)
        buttons.pack(fill='x', padx=self.px(18), pady=self.px(12))
        self.button(buttons, 'Cancel', dialog.destroy).pack(side='right')
        self.button(buttons, 'Prepare', ok, primary=True).pack(side='right', padx=(0, self.px(8)))
        dialog.bind('<Escape>', lambda _event: dialog.destroy())
        dialog.grab_set()
        self.root.wait_window(dialog)
        return result.get('answers')


class OncallAnswersForm(tk.Frame):
    """The on-call answers: release number, date of live and banks (All banks, or chosen names as
    chips). Used by Run now and, later, by the Schedule window."""

    def __init__(self, master, menu, answers=None, suggestions=()):
        super().__init__(master, bg=BG)
        from tkinter import ttk
        answers = answers or {}
        self.menu = menu
        self.banks = []
        self.all_var = tk.BooleanVar(self, value=False)
        grid = dict(sticky='w', pady=self.px(4))
        tk.Label(self, text='Release number', bg=BG, fg=TEXT, font=menu.body_font).grid(row=0, column=0, **grid)
        self.release = tk.Entry(self, font=menu.body_font, relief='solid', bd=1, width=16)
        self.release.grid(row=0, column=1, sticky='w', padx=menu.px(10), pady=menu.px(4))
        tk.Label(self, text='Date of live', bg=BG, fg=TEXT, font=menu.body_font).grid(row=1, column=0, **grid)
        # Persian: a right-to-left entry, text right-aligned.
        self.live_date = tk.Entry(self, font=menu.body_font, relief='solid', bd=1, width=28, justify='right')
        self.live_date.grid(row=1, column=1, sticky='w', padx=menu.px(10), pady=menu.px(4))
        tk.Label(self, text='Banks', bg=BG, fg=TEXT, font=menu.body_font).grid(row=2, column=0, sticky='nw',
                                                                             pady=menu.px(6))
        banks = tk.Frame(self, bg=BG)
        banks.grid(row=2, column=1, sticky='w', padx=menu.px(10), pady=menu.px(4))
        self.all_box = tk.Checkbutton(banks, text='All banks', variable=self.all_var, bg=BG, activebackground=BG,
                                      font=menu.body_font, command=self.refresh)
        self.all_box.pack(anchor='w')
        self.chips = tk.Frame(banks, bg=BG)
        self.chips.pack(anchor='w', fill='x')
        adder = tk.Frame(banks, bg=BG)
        adder.pack(anchor='w', pady=(menu.px(4), 0))
        self.bank_entry = ttk.Combobox(adder, values=list(suggestions), width=22, justify='right')
        self.bank_entry.pack(side='left')
        self.bank_entry.bind('<Return>', lambda _event: self.add_bank())
        menu.button(adder, 'Add', self.add_bank).pack(side='left', padx=(menu.px(6), 0))
        self.release.insert(0, str(answers.get('release') or ''))
        self.live_date.insert(0, str(answers.get('live_date') or ''))
        given = answers.get('banks')
        if given == 'all':
            self.all_var.set(True)
        for name in given if isinstance(given, (list, tuple)) else []:
            self.add_bank(name)
        self.refresh()

    def px(self, value):
        return self.menu.px(value)

    def set_all(self, value):
        self.all_var.set(bool(value))
        self.refresh()

    def add_bank(self, name=None):
        name = ' '.join((self.bank_entry.get() if name is None else name).split())
        if name and name not in self.banks:
            self.banks.append(name)
        self.bank_entry.delete(0, 'end')
        self.refresh()

    def remove_bank(self, name):
        if name in self.banks:
            self.banks.remove(name)
        self.refresh()

    def refresh(self):
        for chip in self.chips.winfo_children():
            chip.destroy()
        if self.all_var.get():
            return
        for name in self.banks:
            chip = tk.Label(self.chips, text=embed_persian(name) + '  ×', bg='#EAF1F7', fg='#284767', font=self.menu.body_font,
                            padx=self.px(8), cursor='hand2')
            chip.pack(side='left', padx=(0, self.px(4)), pady=self.px(2))
            chip.bind('<Button-1>', lambda _event, name=name: self.remove_bank(name))

    def answers(self):
        return {'release': self.release.get().strip(),
                'live_date': ' '.join(self.live_date.get().split()),
                'banks': 'all' if self.all_var.get() else list(self.banks)}

    def errors(self):
        return schedules.validate_answers(self.answers())


class ScrollBody:
    """A Toplevel whose body (self.body, in self.canvas) scrolls while self.footer stays on screen."""

    def px(self, value):
        return self.menu.px(value)

    def max_height(self):
        """The tallest the window may be: the screen less a margin for the title bar and taskbar."""
        return max(240, self.winfo_screenheight() - self.px(110))

    def fit_body(self):
        """Size the scrolling area to its content, capped so the footer always fits on the screen."""
        self.update_idletasks()
        wanted = self.body.winfo_reqheight()
        room = self.max_height() - self.footer.winfo_reqheight()
        self.canvas.configure(width=self.body.winfo_reqwidth(), height=max(120, min(wanted, room)),
                              scrollregion=(0, 0, self.body.winfo_reqwidth(), wanted))
        if wanted <= room:
            self.scrollbar.pack_forget()
        elif not self.scrollbar.winfo_manager():
            self.scrollbar.pack(side='right', fill='y', before=self.canvas)

    def reveal(self, widget):
        """Scroll the body so a focused widget (Tab) is inside the visible part."""
        try:
            name, body = str(widget), str(self.body)
            if name != body and not name.startswith(body + '.'):
                return
            total = max(1, self.body.winfo_reqheight())
            top = widget.winfo_rooty() - self.body.winfo_rooty()
            bottom = top + widget.winfo_height()
            view = self.canvas.winfo_height()
            first = self.canvas.yview()[0] * total
            if top < first:
                self.canvas.yview_moveto(max(0.0, top - self.px(8)) / total)
            elif bottom > first + view:
                self.canvas.yview_moveto(min(total, bottom + self.px(8) - view) / total)
        except tk.TclError:
            pass

    def on_wheel(self, event):
        if isinstance(event.widget, tk.Text):
            return  # a Text scrolls itself
        if self.canvas.yview() != (0.0, 1.0):
            self.canvas.yview_scroll(-1 if event.delta > 0 else 1, 'units')



class ScheduleWindow(ScrollBody, tk.Toplevel):
    """Schedule… for one script: repeat, days or date, time, ask-before-sending and (on-call) the answers.
    A child of the root, not of the Automation screen, so the screen's refresh does not destroy it."""

    DAY_LABELS = (('sat', 'Sat'), ('sun', 'Sun'), ('mon', 'Mon'), ('tue', 'Tue'), ('wed', 'Wed'),
                  ('thu', 'Thu'), ('fri', 'Fri'))
    REPEATS = (('once', 'Once'), ('weekly', 'Every week'), ('daily', 'Every day'))
    CATCH_UP = ('If this PC is off or you are signed out then, it runs when you are back the same day; '
                'otherwise it is marked Missed.')

    def __init__(self, menu, script, existing=None):
        super().__init__(menu.root)
        self.menu = menu
        self.script = script
        self.existing = existing if isinstance(existing, dict) else None
        self.title('Schedule: ' + core.SCRIPTS[script]['title'])
        self.configure(bg=BG)
        self.transient(menu.root)
        saved = self.existing or {}
        now = menu.now()
        default_time = '09:00' if script == 'oncall' else '08:00'
        self.repeat_var = tk.StringVar(self, value=saved.get('repeat') or ('once' if script == 'oncall' else 'weekly'))
        chosen = saved.get('days') if self.existing else ['sat', 'sun', 'mon', 'tue', 'wed']
        self.days = [day for day in schedules.DAYS if day in (chosen or [])]
        self.time_var = tk.StringVar(self, value=str(saved.get('time') or default_time))
        self.date_var = tk.StringVar(self, value=str(saved.get('date') or self.default_date(now, default_time)))
        self.ask_var = tk.BooleanVar(self, value=bool(saved.get('ask', True)))
        self.build()
        for var in (self.repeat_var, self.time_var, self.date_var):
            var.trace_add('write', lambda *_args: self.update_view())
        self.update_view()
        self.footer.lift()  # Tab visits the body's fields before Remove, Cancel and Save
        self.bind('<Escape>', lambda _event: self.destroy())
        try:
            self.grab_set()
        except tk.TclError:  # not viewable yet (a withdrawn root); the window is still usable
            pass
        centre_over(self, menu.root)

    @staticmethod
    def default_date(now, time_text):
        """Today when HH:MM is still ahead, else tomorrow (YYYY-MM-DD)."""
        try:
            hour, minute = int(time_text[:2]), int(time_text[3:5])
        except ValueError:
            hour, minute = 9, 0
        day = now.date() if now < now.replace(hour=hour, minute=minute, second=0, microsecond=0) \
            else now.date() + timedelta(days=1)
        return day.isoformat()

    # ---- building ----
    def build(self):
        menu = self.menu
        body_font, small = menu.body_font, menu.small_font
        # The footer is packed first, at the bottom, so Save and Cancel stay on screen; the rest scrolls.
        self.footer = footer = tk.Frame(self, bg=PANEL)
        footer.pack(fill='x', side='bottom')
        tk.Frame(footer, bg='#E5E5E5', height=1).pack(fill='x')
        inner = tk.Frame(footer, bg=PANEL)
        inner.pack(fill='x', padx=self.px(18), pady=self.px(12))
        self.remove_button = tk.Button(inner, text='Remove schedule', command=self.remove, relief='flat', bd=0,
                                       bg=PANEL, fg=BAD, activebackground=PANEL, activeforeground=BAD,
                                       font=body_font, cursor='hand2', highlightthickness=0)
        if self.existing:
            self.remove_button.pack(side='left')
        self.save_button = menu.button(inner, 'Save', self.save, primary=True)
        self.save_button.pack(side='right')
        self.cancel_button = menu.button(inner, 'Cancel', self.destroy)
        self.cancel_button.pack(side='right', padx=(0, self.px(8)))

        self.scrollbar = tk.Scrollbar(self, orient='vertical')
        self.canvas = tk.Canvas(self, bg=BG, highlightthickness=0, bd=0, yscrollcommand=self.scrollbar.set)
        self.scrollbar.configure(command=self.canvas.yview)
        self.scrollbar.pack(side='right', fill='y')
        self.canvas.pack(side='left', fill='both', expand=True)
        body = tk.Frame(self.canvas, bg=BG, padx=self.px(18))
        self.canvas.create_window((0, 0), window=body, anchor='nw', tags='body')
        body.bind('<Configure>', lambda _event: self.fit_body())
        self.bind('<MouseWheel>', self.on_wheel)
        self.bind('<FocusIn>', lambda event: self.reveal(event.widget))
        self.body = body
        head = tk.Frame(body, bg=BG)
        head.pack(fill='x', pady=(self.px(16), self.px(6)))
        tk.Label(head, text='Schedule: ' + core.SCRIPTS[self.script]['title'], bg=BG, fg=TEXT,
                 font=menu.heading_font, anchor='w').pack(anchor='w')
        sub = ("Your answers are used instead of the script's questions." if self.script == 'oncall'
               else 'Combines the team lists, emails them, then clears columns C–D.')
        tk.Label(head, text=sub, bg=BG, fg=MUTED, font=body_font, anchor='w').pack(anchor='w')

        self.field_errors = {}
        self.repeat_labels = {}
        row = self.field(body, 'Repeat', 'repeat')
        for value, text in self.REPEATS:
            label = self.toggle(row, text, lambda value=value: self.set_repeat(value))
            label.pack(side='left')
            self.repeat_labels[value] = label

        self.on_field = self.field(body, 'On', 'days')
        self.day_labels = {}
        self.days_row = tk.Frame(self.on_field, bg=BG)
        for day, text in self.DAY_LABELS:
            label = self.toggle(self.days_row, text, lambda day=day: self.toggle_day(day))
            label.configure(width=4)
            label.pack(side='left', padx=(0, self.px(3)))
            self.day_labels[day] = label
        self.date_row = tk.Frame(self.on_field, bg=BG)
        self.date_entry = tk.Entry(self.date_row, textvariable=self.date_var, font=body_font, relief='solid', bd=1,
                                   width=12)
        self.date_entry.pack(side='left')
        self.date_persian = tk.Label(self.date_row, text='', bg=BG, fg=MUTED, font=body_font)
        self.date_persian.pack(side='left', padx=(self.px(8), 0))
        self.date_error = self.error_label(body, 'date', self.on_field)

        self.field(body, 'At', 'time')
        self.time_entry = tk.Entry(self.last_field, textvariable=self.time_var, font=body_font, relief='solid', bd=1,
                                   width=7)
        self.time_entry.pack(side='left')
        tk.Label(self.last_field, text='  24-hour HH:MM', bg=BG, fg=MUTED, font=small).pack(side='left')

        self.oncall_form = None
        if self.script == 'oncall':
            answers = (self.existing or {}).get('answers')
            self.oncall_form = OncallAnswersForm(body, menu, answers=answers if isinstance(answers, dict) else None,
                                                 suggestions=menu.oncall_bank_suggestions())
            self.oncall_form.pack(anchor='w', pady=(self.px(10), 0))
            hint = tk.Label(body, text='Same format as the script: «۱۲ تیر» or «جمعه ۱۶ مرداد». Banks are picked by name, '
                                'so a new bank in the data cannot shift the choice.', bg=BG, fg=MUTED, font=small,
                     justify='left', anchor='w', wraplength=self.px(470))
            hint.pack(anchor='w')
            self.answers_error = tk.Label(body, text='', bg=BG, fg=BAD, font=small, justify='left', anchor='w',
                                          wraplength=self.px(470))
            self.answers_error.after_widget = hint
            self.answers_error.pack_forget()

        ask = tk.Frame(body, bg=BG)
        ask.pack(anchor='w', fill='x', pady=(self.px(12), 0))
        self.ask_box = tk.Checkbutton(ask, text='Ask me before sending', variable=self.ask_var, bg=BG,
                                      activebackground=BG, font=menu.title_font, command=self.update_view)
        self.ask_box.pack(anchor='w')
        self.ask_note = tk.Label(ask, text='', bg=BG, fg=MUTED, font=small, justify='left', anchor='w',
                                 wraplength=self.px(470))
        self.ask_note.pack(anchor='w', padx=(self.px(24), 0))

        next_box = tk.Frame(body, bg='#F3F8FD', highlightbackground=ACCENT, highlightthickness=0)
        next_box.pack(fill='x', pady=(self.px(14), 0))
        tk.Frame(next_box, bg=ACCENT, width=self.px(3)).pack(side='left', fill='y')
        words = tk.Frame(next_box, bg='#F3F8FD')
        words.pack(side='left', fill='x', expand=True, padx=self.px(8), pady=self.px(6))
        self.next_label = tk.Label(words, text='', bg='#F3F8FD', fg=TEXT, font=body_font, justify='left', anchor='w',
                                   wraplength=self.px(450))
        self.next_label.pack(anchor='w')
        self.next_note = tk.Label(words, text='', bg='#F3F8FD', fg=MUTED, font=small, justify='left', anchor='w',
                                  wraplength=self.px(450))
        self.next_note.pack(anchor='w')

    def field(self, parent, caption, key):
        """A labelled row; the widgets of the row go in self.last_field. Its error label comes after it."""
        tk.Label(parent, text=caption, bg=BG, fg=TEXT, font=self.menu.title_font, anchor='w').pack(
            anchor='w', pady=(self.px(10), self.px(3)))
        holder = tk.Frame(parent, bg=BG)
        holder.pack(anchor='w')
        self.last_field = holder
        if key != 'date':
            self.error_label(parent, key, holder)
        return holder

    def error_label(self, parent, key, after):
        label = tk.Label(parent, text='', bg=BG, fg=BAD, font=self.menu.small_font, justify='left', anchor='w',
                         wraplength=self.px(470))
        label.after_widget = after  # it is packed right after this widget when it has a message
        self.field_errors[key] = label  # shown (packed) only while it has a message
        return label

    @staticmethod
    def set_error(label, text):
        label.configure(text=text)
        if text:
            label.pack(anchor='w', after=label.after_widget)
        else:
            label.pack_forget()

    def toggle(self, parent, text, command):
        label = tk.Label(parent, text=text, bg=BG, fg=TEXT, font=self.menu.body_font, relief='solid', bd=1,
                         padx=self.px(10), pady=self.px(3), cursor='hand2')
        label.bind('<Button-1>', lambda _event: command())
        return label

    def paint(self, label, on):
        label.configure(bg=ACCENT if on else BG, fg='#FFFFFF' if on else TEXT)

    # ---- state ----
    def set_repeat(self, value):
        self.repeat_var.set(value)

    def toggle_day(self, day):
        if day in self.days:
            self.days.remove(day)
        else:
            self.days.append(day)
        self.days = [d for d in schedules.DAYS if d in self.days]
        self.update_view()

    DIGITS = {ord(c): str(i) for i, c in enumerate('۰۱۲۳۴۵۶۷۸۹')}
    DIGITS.update({ord(c): str(i) for i, c in enumerate('٠١٢٣٤٥٦٧٨٩')})

    def date_value(self):
        try:
            return datetime.strptime(self.date_var.get().translate(self.DIGITS).strip(), '%Y-%m-%d').date()
        except ValueError:
            return None

    def time_text(self):
        """HH:MM, zero-padded and in ASCII digits when it reads as a time; otherwise the text as typed."""
        text = self.time_var.get().translate(self.DIGITS).strip()
        match = re.fullmatch(r'(\d{1,2}):(\d{2})', text)
        return '%02d:%s' % (int(match.group(1)), match.group(2)) if match else text

    def values(self):
        """The schedule as it would be saved. created_at (from when occurrences count) is kept only while the
        timing is unchanged; a new repeat, time, days or date starts the schedule's history now, so an edit
        never produces missed runs or an earlier run later the same day."""
        repeat = self.repeat_var.get()
        saved = self.existing or {}
        values = {
            'script': self.script,
            'repeat': repeat,
            'days': list(self.days) if repeat == 'weekly' else [],
            'date': (self.date_value().isoformat() if self.date_value() else
                     self.date_var.get().translate(self.DIGITS).strip()) if repeat == 'once' else None,
            'time': self.time_text(),
            'ask': bool(self.ask_var.get()),
            'answers': self.oncall_form.answers() if self.oncall_form is not None else None,
            'created_at': self.menu.now().strftime(schedules.ISO),
        }
        if saved.get('created_at') and self.same_timing(values, saved):
            values['created_at'] = saved['created_at']
        return values

    @classmethod
    def same_timing(cls, new, old):
        def when(schedule):
            repeat = schedule.get('repeat')
            return (repeat, str(schedule.get('time') or ''),
                    sorted(schedule.get('days') or []) if repeat == 'weekly' else [],
                    str(schedule.get('date') or '') if repeat == 'once' else '')
        return when(new) == when(old)

    def errors(self):
        return schedules.validate(self.values(), self.menu.now())

    def update_view(self):
        repeat = self.repeat_var.get()
        for value, label in self.repeat_labels.items():
            self.paint(label, value == repeat)
        for day, label in self.day_labels.items():
            self.paint(label, day in self.days)
        self.days_row.pack_forget()
        self.date_row.pack_forget()
        if repeat == 'weekly':
            self.days_row.pack(anchor='w')
        elif repeat == 'once':
            self.date_row.pack(anchor='w')
        day = self.date_value()
        self.date_persian.configure(text='(%s)' % persian_display(day, year=True) if day else '')
        time_text = self.time_text()
        if self.script == 'oncall':
            self.ask_note.configure(text='Unchecked: it sends at %s with these answers and nobody there '
                                         '(this replaces typing SEND).' % time_text)
        else:
            self.ask_note.configure(text='At %s it prepares the email and waits for your approval. '
                                         'Unchecked: it sends by itself.' % time_text)
        self.update_next()

    def update_next(self):
        values = self.values()
        upcoming = None
        try:
            if not [e for e in schedules.validate(dict(values, script=self.script,
                                                        answers={'release': '1', 'live_date': '۱ تیر',
                                                                 'banks': 'all'}), self.menu.now())]:
                upcoming = schedules.next_run(values, self.menu.now())
        except (KeyError, ValueError):
            upcoming = None
        once = values['repeat'] == 'once'
        if upcoming is None:
            self.next_label.configure(text='Runs once: not in the future yet' if once
                                      else 'Next run: choose days and a valid time')
            self.next_note.configure(text='')
        elif once:
            self.next_label.configure(text='Runs once: %s.' % when_text(upcoming))
            self.next_note.configure(text='Same-day catch-up only.')
        else:
            self.next_label.configure(text='Next run: %s' % when_text(upcoming))
            self.next_note.configure(text=self.CATCH_UP)

    # ---- actions ----
    def show_errors(self, errors):
        for label in self.field_errors.values():
            self.set_error(label, '')
        if self.oncall_form is not None:
            self.set_error(self.answers_error, '')
        grouped = {}
        for error in errors:
            if error.startswith('Time'):
                key = 'time'
            elif error.startswith(('Choose at least one day',)):
                key = 'days'
            elif error.startswith(('Choose a date', 'The date and time')):
                key = 'date'
            elif error.startswith(('Release number', 'Date of live', 'Banks', 'On-call answers')):
                key = 'answers'
            else:
                key = 'repeat'
            grouped.setdefault(key, []).append(error)
        for key, lines in grouped.items():
            target = self.answers_error if key == 'answers' else self.field_errors[key]
            self.set_error(target, '\n'.join(lines))
        self.shown_errors = grouped

    def save(self):
        """Validate, install the tasks, then write schedules.json. False when nothing was saved."""
        self.show_errors([])
        errors = self.errors()
        if errors:
            self.show_errors(errors)
            return False
        schedule = self.values()
        python = self.menu.runtime_python
        try:
            stored = schedules.load(self.menu.get_state())
        except (OSError, ValueError) as error:
            messagebox.showerror(TITLE, 'The schedules file is damaged: %s' % error, parent=self)
            return False
        try:
            was_installed = bool(self.existing) and bool(self.menu.task_installed(self.script))
        except Exception:
            was_installed = False
        installed = False
        try:
            schedules.install(ROOT, schedule, python)
            installed = True
            schedules.ensure_catch_up(ROOT, python)
            stored[self.script] = schedule
            schedules.save(self.menu.get_state(), stored)
        except Exception as error:  # a Task Scheduler or disk failure: report it, change nothing saved
            message = 'The schedule was not saved: %s' % error
            if installed:
                try:
                    if was_installed:
                        schedules.install(ROOT, self.existing, python)  # put the previous task back
                    else:
                        schedules.uninstall(ROOT, self.script)  # it did not exist before this save
                except Exception as rollback:
                    message += ('\n\nThe Windows task could not be put back as it was (%s). '
                                'Open Schedule... and Save again.' % rollback)
            messagebox.showerror(TITLE, message, parent=self)
            return False
        self.finish()
        return True

    def remove(self):
        if not self.existing:
            return
        title = core.SCRIPTS[self.script]['title']
        if not messagebox.askyesno(TITLE, 'Remove the schedule of "%s"?' % title, default='no', parent=self):
            return
        try:
            stored = schedules.load(self.menu.get_state())
            schedules.uninstall(ROOT, self.script)
            stored.pop(self.script, None)
            schedules.save(self.menu.get_state(), stored)
        except Exception as error:
            messagebox.showerror(TITLE, 'The schedule was not removed: %s' % error, parent=self)
            return
        try:
            schedules.remove_catch_up_if_unused(ROOT, stored)
        except Exception as error:
            messagebox.showerror(TITLE, 'The schedule was removed, but the catch-up task could not be: %s' % error,
                                 parent=self)
        self.finish()

    def finish(self):
        menu = self.menu
        self.destroy()
        if menu.view == 'automation' and menu.child is None:
            menu.show_automation()


class ReviewWindow(ScrollBody, tk.Toplevel):
    """What will be emailed, to whom, and Approve / Cancel. A child of the root (not of the Automation
    screen). `read_only` (or any run that is not waiting) shows the same content with the status instead
    of Approve. Closing or Escape only closes the window: nothing is cancelled."""

    NOTE = 'Cancel: nothing is sent and no file is cleared.'
    STATUS_WORDS = {'sent': 'Sent', 'cancelled': 'Cancelled', 'missed': 'Missed', 'sending': 'Sending…',
                    'waiting': 'Waiting for approval', 'prepared': 'Waiting for approval'}

    def __init__(self, menu, run_id, read_only=False):
        super().__init__(menu.root)
        self.menu = menu
        self.run_id = run_id
        self.run_dir = menu.get_state() / 'runs' / run_id
        try:
            plan = core.read_plan(self.run_dir)
        except (OSError, ValueError):
            plan = {}
        self.plan = plan if isinstance(plan, dict) else {}
        self.emails = [e for e in self.plan.get('emails') or [] if isinstance(e, dict)]
        self.blocked = [b for b in self.plan.get('blocked') or [] if isinstance(b, dict)]
        rec = next((r for r in menu.read_runs() if r['run_id'] == run_id), None)
        self.rec = rec
        self.status = rec['status'] if rec else None
        # Only a run that is still waiting can be approved (an expired one shows as expired here).
        self.read_only = bool(read_only) or self.status != 'waiting'
        self.script = self.plan.get('script') or (rec or {}).get('script')
        self.title_text = core.SCRIPTS.get(self.script, {}).get('title', 'Run')
        self.selected = None
        self.busy = False
        self.refused = False
        self.item_frames = []
        self.blocked_items = []
        self.blocked_labels = []
        self.attachment_links = []
        self.count_labels = {}
        self.counts = self.count_things()
        self.title('Review before sending: ' + self.title_text)
        self.configure(bg=BG)
        self.transient(menu.root)
        self.build()
        self.footer.lift()  # Tab visits the body before Cancel and Approve
        self.bind('<Escape>', lambda _event: self.on_escape())
        if self.emails:
            self.select(0)
        try:
            self.grab_set()
        except tk.TclError:  # not viewable yet (a withdrawn root); the window is still usable
            pass
        centre_over(self, menu.root)

    def on_escape(self):
        self.destroy()  # only closes: nothing is cancelled or sent

    # ---- facts ----
    def count_things(self):
        people = set()
        attachments = 0
        for email in self.emails:
            for key in ('to', 'cc'):
                people.update(str(a).strip().lower() for a in email.get(key) or [] if str(a).strip())
            attachments += len(email.get('attachments') or [])
        return {'emails': len(self.emails), 'people': len(people), 'attachments': attachments,
                'blocked': len(self.blocked)}

    def header_text(self):
        plan = self.plan
        parts = [{'scheduled': 'Scheduled', 'run-now': 'Run now'}.get(plan.get('trigger'), '')]
        at = parse_iso(plan.get('prepared_at') or (self.rec or {}).get('prepared_at'))
        if at is not None:
            parts.append('prepared ' + when_text(at))
        answers = plan.get('answers')
        if isinstance(answers, dict) and answers:
            banks = answers.get('banks')
            banks = 'all banks' if banks == 'all' else 'banks ' + rtl(', '.join(str(b) for b in banks or []))
            parts += ['release %s' % answers.get('release', '?'), rtl(str(answers.get('live_date', '?'))), banks]
        if not self.read_only:
            parts.append('expires at midnight')
        text = ' · '.join(part for part in parts if part)
        fake = core.fake_outlook_path()
        if fake:
            text = 'FAKE OUTLOOK: %s - nothing is really sent\n%s' % (fake, text)
        return text

    def status_text(self):
        status = self.status
        detail = (self.rec or {}).get('detail') or {}
        if status is None:
            return 'This run was not found.'
        if status == 'expired':
            return 'Expired at midnight — nothing was sent.'
        if status == 'failed':
            error = str(detail.get('error') or '').strip().splitlines()
            return 'Failed: ' + (error[0] if error else 'see the messages')
        return self.STATUS_WORDS.get(status, str(status))

    # ---- building ----
    def build(self):
        menu = self.menu
        body_font, small = menu.body_font, menu.small_font
        self.footer = footer = tk.Frame(self, bg=PANEL)
        footer.pack(fill='x', side='bottom')
        tk.Frame(footer, bg='#E5E5E5', height=1).pack(fill='x')
        inner = tk.Frame(footer, bg=PANEL)
        inner.pack(fill='x', padx=self.px(18), pady=self.px(12))
        self.approve_button = menu.button(inner, 'Approve and send %d email%s' % (
            len(self.emails), '' if len(self.emails) == 1 else 's'), self.approve, primary=True)
        if self.read_only:
            self.approve_button.configure(state='disabled')
            self.cancel_button = menu.button(inner, 'Close', self.destroy)
            self.cancel_button.pack(side='right')
        else:
            if not self.emails:
                self.approve_button.configure(state='disabled')
            self.approve_button.pack(side='right')
            self.cancel_button = menu.button(inner, 'Cancel', self.cancel)
            self.cancel_button.pack(side='right', padx=(0, self.px(8)))
            tk.Label(inner, text=self.NOTE, bg=PANEL, fg=MUTED, font=small, anchor='w', justify='left',
                     wraplength=self.px(380)).pack(side='left')

        self.scrollbar = tk.Scrollbar(self, orient='vertical')
        self.canvas = tk.Canvas(self, bg=BG, highlightthickness=0, bd=0, yscrollcommand=self.scrollbar.set)
        self.scrollbar.configure(command=self.canvas.yview)
        self.scrollbar.pack(side='right', fill='y')
        self.canvas.pack(side='left', fill='both', expand=True)
        body = tk.Frame(self.canvas, bg=BG, padx=self.px(18))
        self.canvas.create_window((0, 0), window=body, anchor='nw', tags='body')
        body.bind('<Configure>', lambda _event: self.fit_body())
        self.bind('<MouseWheel>', self.on_wheel)
        self.bind('<FocusIn>', lambda event: self.reveal(event.widget))
        self.body = body
        width = self.px(780)

        head = tk.Frame(body, bg=BG)
        head.pack(fill='x', pady=(self.px(16), self.px(4)))
        tk.Label(head, text='Review before sending: ' + self.title_text, bg=BG, fg=TEXT, font=menu.heading_font,
                 anchor='w').pack(anchor='w')
        self.header_label = tk.Label(head, text=self.header_text(), bg=BG, fg=MUTED, font=small, anchor='w',
                                     justify='left', wraplength=width)
        self.header_label.pack(anchor='w')
        self.status_label = tk.Label(head, text='', bg=BG, fg=TEXT, font=menu.title_font, anchor='w',
                                     justify='left', wraplength=width)
        if self.read_only:
            tone = {'sent': GOOD, 'failed': BAD}.get(self.status, WARN)
            self.status_label.configure(text=self.status_text(), fg=tone)
            self.status_label.pack(anchor='w', pady=(self.px(4), 0))

        tiles = tk.Frame(body, bg=BG)
        tiles.pack(fill='x', pady=(self.px(6), 0))
        one = self.counts['emails'] == 1
        if self.read_only:
            sent = 'email was sent' if one else 'emails were sent'
        else:
            sent = 'email will be sent' if one else 'emails will be sent'
        captions = (('emails', sent),
                    ('people', 'people (To + CC)'),
                    ('attachments', 'attachment%s' % ('' if self.counts['attachments'] == 1 else 's')),
                    ('blocked', 'team gets no email' if self.counts['blocked'] == 1 else 'teams get no email'))
        for index, (key, caption) in enumerate(captions):
            tile = tk.Frame(tiles, bg=BG, highlightbackground='#E3E3E3', highlightthickness=1)
            tile.grid(row=0, column=index, sticky='nsew', padx=(0 if index == 0 else self.px(10), 0))
            tiles.columnconfigure(index, weight=1, uniform='tile')
            red = key == 'blocked' and self.counts[key] > 0
            value = tk.Label(tile, text=str(self.counts[key]), bg=BG, fg=BAD if red else TEXT, font=menu.heading_font,
                             anchor='w')
            value.pack(anchor='w', padx=self.px(10), pady=(self.px(4), 0))
            tk.Label(tile, text=caption, bg=BG, fg=MUTED, font=small, anchor='w').pack(
                anchor='w', padx=self.px(10), pady=(0, self.px(4)))
            self.count_labels[key] = value

        for entry in self.blocked:
            text = '%s — %s. %s' % (entry.get('label', '?'), str(entry.get('reason', '')).rstrip('.'),
                                    entry.get('consequence', ''))
            self.blocked_labels.append(self.note_box(body, embed_persian(text.strip()), '#FDE7E9', BAD))
        after = [str(line) for line in self.plan.get('after_sending') or [] if str(line).strip()]
        self.after_label = None
        if after:
            heading = 'Planned after sending:' if self.read_only else 'After sending:'
            self.after_label = self.note_box(body, embed_persian(heading + '\n' + '\n'.join(after)), '#F3F8FD',
                                             ACCENT)

        cols = tk.Frame(body, bg=BG, highlightbackground='#D9D9D9', highlightthickness=1)
        cols.pack(fill='x', pady=(self.px(12), self.px(14)))
        self.build_list(cols)
        self.build_detail(cols)

    def note_box(self, parent, text, colour, stripe):
        box = tk.Frame(parent, bg=colour)
        box.pack(fill='x', pady=(self.px(8), 0))
        tk.Frame(box, bg=stripe, width=self.px(3)).pack(side='left', fill='y')
        label = tk.Label(box, text=text, bg=colour, fg=TEXT, font=self.menu.small_font, anchor='w', justify='left',
                         wraplength=self.px(740))
        label.pack(side='left', fill='x', expand=True, padx=self.px(8), pady=self.px(6))
        return label

    def build_list(self, cols):
        menu = self.menu
        holder = tk.Frame(cols, bg=BG, width=self.px(260))
        holder.pack(side='left', fill='y')
        holder.pack_propagate(False)
        tk.Frame(cols, bg='#D9D9D9', width=1).pack(side='left', fill='y')
        for index, email in enumerate(self.emails):
            item = tk.Frame(holder, bg=BG, cursor='hand2')
            item.pack(fill='x')
            stripe = tk.Frame(item, bg=BG, width=self.px(3))
            stripe.pack(side='left', fill='y')
            words = tk.Frame(item, bg=BG)
            words.pack(side='left', fill='x', expand=True, padx=self.px(8), pady=self.px(6))
            name = tk.Label(words, text=embed_persian(str(email.get('label', email.get('id', '?')))), bg=BG, fg=TEXT,
                            font=menu.group_font, anchor='w')
            name.pack(anchor='w')
            to = [str(a) for a in email.get('to') or []]
            summary = (to[0] + (' +%d' % (len(to) - 1) if len(to) > 1 else '')) if to else '(no To address)'
            count = len(email.get('attachments') or [])
            if count:
                summary += ' · 📎 %d' % count
            sub = tk.Label(words, text=summary, bg=BG, fg=MUTED, font=menu.small_font, anchor='w')
            sub.pack(anchor='w')
            tk.Frame(holder, bg='#EEEEEE', height=1).pack(fill='x')
            for widget in (item, words, name, sub):
                widget.bind('<Button-1>', lambda _event, index=index: self.select(index))
            self.item_frames.append({'frame': item, 'stripe': stripe, 'words': words, 'labels': (name, sub)})
        for entry in self.blocked:
            item = tk.Frame(holder, bg=BG)
            item.pack(fill='x')
            tk.Frame(item, bg=BG, width=self.px(3)).pack(side='left', fill='y')
            words = tk.Frame(item, bg=BG)
            words.pack(side='left', fill='x', expand=True, padx=self.px(8), pady=self.px(6))
            name = tk.Label(words, text=embed_persian(str(entry.get('label', '?'))), bg=BG, fg=BAD,
                            font=menu.group_font, anchor='w')
            name.pack(anchor='w')
            tk.Label(words, text='Not sent: ' + str(entry.get('reason', '')), bg=BG, fg=BAD, font=menu.small_font,
                     anchor='w', justify='left', wraplength=self.px(230)).pack(anchor='w')
            tk.Frame(holder, bg='#EEEEEE', height=1).pack(fill='x')
            self.blocked_items.append(name)

    def build_detail(self, cols):
        menu = self.menu
        small = menu.small_font
        det = tk.Frame(cols, bg=BG)
        det.pack(side='left', fill='both', expand=True)
        meta = tk.Frame(det, bg=BG)
        meta.pack(fill='x', padx=self.px(12), pady=self.px(8))
        self.detail = {}
        for row, (key, caption) in enumerate((('from', 'From'), ('to', 'To'), ('cc', 'CC'), ('subject', 'Subject'),
                                              ('attached', 'Attached'))):
            tk.Label(meta, text=caption, bg=BG, fg=MUTED, font=small, width=8, anchor='nw').grid(
                row=row, column=0, sticky='nw')
            if key == 'attached':
                holder = tk.Frame(meta, bg=BG)
                holder.grid(row=row, column=1, sticky='w')
                self.detail[key] = holder
            else:
                label = tk.Label(meta, text='', bg=BG, fg=TEXT, font=small, anchor='w', justify='left',
                                 wraplength=self.px(420))
                label.grid(row=row, column=1, sticky='w')
                self.detail[key] = label
        tk.Frame(det, bg='#EEEEEE', height=1).pack(fill='x')
        holder = tk.Frame(det, bg='#F3F4F6', padx=self.px(10), pady=self.px(8))
        holder.pack(fill='both', expand=True)
        box = tk.Frame(holder, bg='#E5E7EB', padx=1, pady=1)
        box.pack(fill='both', expand=True)
        scroll = tk.Scrollbar(box)
        self.body_text = tk.Text(box, height=12, width=52, wrap='word', bg=BG, fg=TEXT, font=menu.body_font, relief='flat',
                                 bd=0, padx=self.px(10), pady=self.px(8), highlightthickness=0, cursor='arrow',
                                 yscrollcommand=scroll.set, state='disabled')
        scroll.configure(command=self.body_text.yview)
        scroll.pack(side='right', fill='y')
        self.body_text.pack(side='left', fill='both', expand=True)
        margin = self.px(6)  # keeps the first letter of a wrapped right-justified line from being clipped
        self.body_text.tag_configure('rtl', justify='right', lmargin1=margin, lmargin2=margin, rmargin=margin)
        self.body_text.tag_configure('ltr', justify='left')
        actions = tk.Frame(det, bg=BG)
        actions.pack(fill='x', padx=self.px(12), pady=(self.px(2), self.px(8)))
        self.show_button = menu.button(actions, 'Show as email', self.show_as_email)
        self.show_button.pack(side='right')
        tk.Label(actions, text='Opens this email as it will look when it arrives.', bg=BG, fg=MUTED,
                 font=small).pack(side='left')
        if not self.emails:
            self.show_button.configure(state='disabled')

    # ---- selection ----
    def select(self, index):
        if not 0 <= index < len(self.emails):
            return
        self.selected = index
        email = self.emails[index]
        for number, parts in enumerate(self.item_frames):
            on = number == index
            colour = HOVER if on else BG
            for widget in (parts['frame'], parts['words']) + parts['labels']:
                widget.configure(bg=colour)
            parts['stripe'].configure(bg=ACCENT if on else BG)
        self.detail['from'].configure(text='your Outlook account')
        self.detail['to'].configure(text='; '.join(str(a) for a in email.get('to') or []) or '—')
        self.detail['cc'].configure(text='; '.join(str(a) for a in email.get('cc') or []) or '—')
        self.detail['subject'].configure(text=rtl(str(email.get('subject', ''))))
        holder = self.detail['attached']
        for child in holder.winfo_children():
            child.destroy()
        self.attachment_links = []
        files = [str(a) for a in email.get('attachments') or []]
        if not files:
            tk.Label(holder, text='none', bg=BG, fg=MUTED, font=self.menu.small_font).pack(side='left')
        for name in files:
            link = tk.Label(holder, text=Path(name).name, bg='#EAF1F7', fg=ACCENT, font=self.menu.small_font,
                            relief='flat', bd=0, highlightthickness=1, highlightbackground='#C4D3E1', padx=self.px(6),
                            cursor='hand2')
            link.bind('<Button-1>', lambda _event, name=name: self.open_attachment(name))
            link.pack(side='left', padx=(0, self.px(6)))
            self.attachment_links.append(link)
        self.show_body(email)

    def show_body(self, email):
        try:
            html_text = (self.run_dir / str(email.get('html_file', ''))).read_text(encoding='utf-8', errors='replace')
            text = html_to_text(html_text) or '(the email has no text)'
        except OSError:
            text = '(the email file could not be read)'
        box = self.body_text
        box.configure(state='normal')
        box.delete('1.0', 'end')
        lines = text.split('\n')
        for number, line in enumerate(lines):
            persian = has_persian(line)
            box.insert('end', rtl(line), 'rtl' if persian else 'ltr')
            if number < len(lines) - 1:
                box.insert('end', '\n')
        box.configure(state='disabled')
        box.yview_moveto(0)

    def open_attachment(self, name):
        try:
            os.startfile(str(self.run_dir / name))
        except (AttributeError, OSError) as error:
            messagebox.showerror(TITLE, 'The file could not be opened: %s' % error, parent=self)

    def show_as_email(self):
        if self.selected is None:
            return
        path = self.run_dir / str(self.emails[self.selected].get('html_file', ''))
        if not path.is_file():
            messagebox.showerror(TITLE, 'The email file is missing.', parent=self)
            return
        edge = shutil.which('msedge') or next((p for p in edge_paths() if os.path.isfile(p)), None)
        if edge:
            try:
                subprocess.Popen([edge, '--app=' + path.absolute().as_uri()])
                return
            except OSError:
                pass
        try:
            os.startfile(str(path))
        except (AttributeError, OSError) as error:
            messagebox.showerror(TITLE, 'The email could not be opened: %s' % error, parent=self)

    # ---- actions ----
    def approve(self):
        if self.busy or self.refused or self.read_only or not self.emails:
            return
        self.busy = True
        self.approve_button.configure(state='disabled')
        self.cancel_button.configure(state='disabled')
        menu = self.menu
        reason = core.can_send(menu.get_state(), self.run_id, menu.now())
        if reason:
            messagebox.showerror(TITLE, reason, parent=self)
            self.refused = True  # Approve stays disabled; Cancel and closing still work
            self.busy = False
            self.cancel_button.configure(state='normal')
            return
        if menu.child is not None:
            messagebox.showerror(TITLE, 'Another script is still running in the menu. Wait for it to finish, '
                                        'then approve again.', parent=self)
            self.busy = False
            self.approve_button.configure(state='normal')
            self.cancel_button.configure(state='normal')
            return
        self.destroy()
        menu.run_runner(['send', self.run_id], self.title_text)

    def cancel(self):
        if self.busy or self.read_only:
            return
        if not messagebox.askyesno(TITLE, 'Cancel this run? Nothing will be sent.', default='no', parent=self):
            return
        menu = self.menu
        if menu.child is not None:
            messagebox.showerror(TITLE, 'Another script is still running in the menu. Wait for it to finish, '
                                        'then cancel again.', parent=self)
            return
        self.busy = True
        self.destroy()
        menu.run_runner(['cancel', self.run_id], self.title_text)


ARABIC_SCRIPT = re.compile('[֐-ࣿיִ-﷿ﹰ-﻿]')


def has_persian(text):
    return bool(ARABIC_SCRIPT.search(text))


def rtl(text):
    """Text with Persian/Arabic letters inside a right-to-left embedding, so Tk reads it right to left."""
    return RLE + text + PDF if has_persian(text) else text


_PERSIAN_LETTERS = '[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]+'
PERSIAN_RUN = re.compile(_PERSIAN_LETTERS + '(?:[ \u200c]+' + _PERSIAN_LETTERS + ')*')


def embed_persian(text):
    """An English line with Persian names in it ("Manager · بانک ملت"): each run of Persian words gets its own
    right-to-left embedding, one per line, so a multi-word name reads right to left and the English around it
    stays left to right."""
    return '\n'.join(PERSIAN_RUN.sub(lambda m: RLE + m.group(0) + PDF, line) for line in str(text).split('\n'))


def edge_paths():
    """Where Microsoft Edge normally lives."""
    return [os.path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
            for base in (os.environ.get('ProgramFiles(x86)'), os.environ.get('ProgramFiles')) if base]


class TextExtractor(HTMLParser):
    """The readable text of an email's HTML: p, div, br, headings and list items start new lines (also inside
    table cells, as the on-call templates wrap the whole body in one), the cells of a table row are joined by
    " · " (a stack of tables, so only the innermost table's row is joined), style/script/head are skipped."""

    BLOCKS = {'p', 'div', 'br', 'li', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'}
    SKIPPED = {'style', 'script', 'head', 'title'}
    CELLS = {'td', 'th'}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.lines = []
        self.pieces = []
        self.tables = []  # one {'row': cells of the open row or None, 'in_cell': bool} per open table
        self.skipping = 0

    @staticmethod
    def squash(pieces):
        return ' '.join(''.join(pieces).split())

    def end_line(self):
        text = self.squash(self.pieces)
        self.pieces = []
        if text:
            self.lines.append(text)

    def close_cell(self):
        table = self.tables[-1] if self.tables else None
        if table is not None and table['in_cell']:
            table['in_cell'] = False
            table['row'].append(self.squash(self.pieces))
            self.pieces = []

    def end_row(self):
        if not self.tables:
            return
        self.close_cell()
        cells = [cell for cell in self.tables[-1]['row'] or [] if cell]
        self.tables[-1]['row'] = None
        if cells:
            self.lines.append(' · '.join(cells))

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIPPED:
            self.skipping += 1
        elif tag == 'table':
            self.end_line()
            self.tables.append({'row': None, 'in_cell': False})
        elif tag == 'tr':
            self.end_line()
            if self.tables:
                self.end_row()
                self.tables[-1]['row'] = []
        elif tag in self.CELLS:
            self.end_line()
            if self.tables:
                self.close_cell()
                if self.tables[-1]['row'] is None:
                    self.tables[-1]['row'] = []
                self.tables[-1]['in_cell'] = True
        elif tag in self.BLOCKS:
            self.end_line()

    def handle_endtag(self, tag):
        if tag in self.SKIPPED:
            self.skipping = max(0, self.skipping - 1)
        elif tag in self.CELLS:
            self.close_cell()
        elif tag == 'tr':
            self.end_line()
            self.end_row()
        elif tag == 'table':
            self.end_line()
            if self.tables:
                self.end_row()
                self.tables.pop()
        elif tag in self.BLOCKS:
            self.end_line()

    def handle_data(self, data):
        if not self.skipping:
            self.pieces.append(data)

    def result(self):
        self.end_line()
        while self.tables:
            self.end_row()
            self.tables.pop()
        self.end_line()
        return '\n'.join(self.lines)


def html_to_text(html):
    """Plain text of an email body (see TextExtractor)."""
    parser = TextExtractor()
    parser.feed(html or '')
    parser.close()
    return parser.result()


def centre_over(window, parent):
    window.update_idletasks()
    try:
        x = parent.winfo_rootx() + max(0, (parent.winfo_width() - window.winfo_reqwidth()) // 2)
        y = parent.winfo_rooty() + max(0, (parent.winfo_height() - window.winfo_reqheight()) // 4)
        window.geometry('+%d+%d' % (x, y))
    except tk.TclError:
        pass


def parse_iso(text):
    try:
        return datetime.strptime(text, '%Y-%m-%dT%H:%M:%S')
    except (TypeError, ValueError):
        return None


WEEKDAY_NAMES = ('Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun')
MONTH_NAMES = ('Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec')


RLE, PDF = '‫', '‬'  # right-to-left embedding: Tk lays out bidi text by these (RLI is not drawn)


def persian_display(day, year=False):
    """The Persian date for Tk labels: in the logical order of schedules.persian_date ("۱۷ آذر"), inside
    a right-to-left embedding. Without it Tk, in a left-to-right line, puts the day at the left and
    the month at the right, which a Persian reader reads reversed."""
    return RLE + schedules.persian_date(day, year) + PDF


def when_text(when):
    """"Tue 8 Dec 08:00 (۱۷ آذر)": the weekday, the date and time, and the Persian date."""
    if when is None:
        return '?'
    return '%s %d %s %s (%s)' % (WEEKDAY_NAMES[when.weekday()], when.day, MONTH_NAMES[when.month - 1],
                                 when.strftime('%H:%M'), persian_display(when.date()))



def open_in_browser(url):
    try:
        os.startfile(url)
    except (AttributeError, OSError):
        webbrowser.open(url)


def centre(root):
    root.update_idletasks()
    width, height = root.winfo_reqwidth(), root.winfo_reqheight()
    x = (root.winfo_screenwidth() - width) // 2
    y = max(0, (root.winfo_screenheight() - height) // 3)
    root.geometry(f'+{x}+{y}')


def already_open():
    """True when this folder's menu window is already open; it is brought to the front."""
    if not _k32:
        return False
    name = 'Local\\PIPlanner5Menu-' + hashlib.sha256(str(ROOT).lower().encode()).hexdigest()[:16]
    globals()['_instance_mutex'] = _k32.CreateMutexW(None, False, name)
    if ctypes.get_last_error() != 183:  # ERROR_ALREADY_EXISTS
        return False
    window = _user32.FindWindowW('TkTopLevel', TITLE)
    if window and _user32.IsWindowVisible(window):
        _user32.ShowWindow(window, 9)  # SW_RESTORE
        _user32.SetForegroundWindow(window)
    return True


def startup_options(argv):
    """{'starter', 'automation', 'run'} from the command line: [starter.bat] [--automation] [--run <id>]."""
    options = {'starter': DEFAULT_STARTER, 'automation': False, 'run': None}
    args = list(argv)
    while args:
        arg = args.pop(0)
        if arg == '--automation':
            options['automation'] = True
        elif arg == '--run' and args:
            options['run'] = args.pop(0)
            options['automation'] = True
        elif not arg.startswith('--'):
            options['starter'] = Path(arg)
    return options


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    options = startup_options(argv)
    starter = options['starter']
    prepare_process()
    if already_open():
        return
    ignore_ctrl_c(True)
    root = tk.Tk()
    menu = StartMenu(root, starter.resolve())
    if options['automation']:
        menu.show_automation()
        if options['run']:
            menu.open_review(options['run'])
    centre(root)
    root.lift()
    root.attributes('-topmost', True)
    root.after(300, lambda: root.attributes('-topmost', False))
    root.focus_force()
    if menu.links:
        menu.links[0].focus_set()
    root.mainloop()


if __name__ == '__main__':
    main()
