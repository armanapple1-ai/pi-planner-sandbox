"""Store the Jira login encrypted with Windows DPAPI for the current OS user."""

import ctypes as ct
from ctypes import wintypes as wt
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile


class Blob(ct.Structure):
    _fields_ = [('size', wt.DWORD), ('data', ct.POINTER(ct.c_ubyte))]


NO_UI = 1  # CRYPTPROTECT_UI_FORBIDDEN


class Vault:
    def __init__(self, directory=None):
        if directory is None:
            profile = os.environ.get('LOCALAPPDATA')
            if not profile:
                raise OSError('Windows local application data is unavailable')
            directory = Path(profile) / 'PI Planner' / 'remembered-jira'
        self.directory = Path(directory)
        self._crypt = ct.WinDLL('crypt32', use_last_error=True)
        self._free = ct.WinDLL('kernel32').LocalFree
        self._free.argtypes = [ct.c_void_p]
        self._free.restype = ct.c_void_p

    def _transform(self, api_name, contents):
        call = getattr(self._crypt, api_name)
        call.argtypes = [ct.POINTER(Blob), ct.c_void_p, ct.c_void_p, ct.c_void_p,
                         ct.c_void_p, wt.DWORD, ct.POINTER(Blob)]
        call.restype = wt.BOOL
        buffer = (ct.c_ubyte * len(contents)).from_buffer_copy(contents)
        source = Blob(len(buffer), buffer)
        result = Blob()
        try:
            if not call(ct.byref(source), None, None, None, None, NO_UI, ct.byref(result)):
                raise ct.WinError(ct.get_last_error())
            return ct.string_at(result.data, result.size)
        finally:
            ct.memset(buffer, 0, len(buffer))
            if result.data:
                ct.memset(result.data, 0, result.size)
                self._free(result.data)

    def read(self, target):
        try:
            protected = (self.directory / target).read_bytes()
        except FileNotFoundError:
            return None
        entry = json.loads(self._transform('CryptUnprotectData', protected))
        if (not isinstance(entry, list) or len(entry) != 3 or not isinstance(entry[0], str)
                or not isinstance(entry[1], str) or not isinstance(entry[2], bool)):
            raise ValueError('Invalid remembered credential')
        return tuple(entry)

    def write(self, target, username, password, hello_required):
        protected = self._transform('CryptProtectData', json.dumps([username, password, hello_required]).encode('utf-8'))
        self.directory.mkdir(parents=True, exist_ok=True)
        temporary = None
        try:
            with NamedTemporaryFile(dir=self.directory, delete=False) as pending:
                temporary = Path(pending.name)
                pending.write(protected)
            temporary.replace(self.directory / target)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)

    def delete(self, target):
        (self.directory / target).unlink(missing_ok=True)
