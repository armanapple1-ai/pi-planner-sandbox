"""Request Windows Hello consent from the local desktop, using the WinRT ABI."""

import ctypes as ct
from ctypes import wintypes as wt
from contextlib import contextmanager
import sys
import threading
import time
from uuid import UUID, uuid5


UI = 'Windows.Security.Credentials.UI.'
VERIFIER = UI + 'UserConsentVerifier'
STATICS = UUID('af4f3f91-564c-4ddc-b8b5-973447627c65')
INTEROP = UUID('39e050c3-4e74-441a-8dc0-b81104df949c')
ASYNC_INFO = UUID('00000036-0000-0000-c000-000000000046')
ASYNC_NAMESPACE = UUID('11f47ad5-7b73-42c0-abae-878b1e16adee')
ASYNC_OPERATION = '9fc2b0bb-e446-44e2-aa61-9cab8f636af2'
VERIFY_RESULT = uuid5(ASYNC_NAMESPACE, f'pinterface({{{ASYNC_OPERATION}}};enum({UI}UserConsentVerificationResult;i4))')
_prompt = threading.Lock()
_ptr = ct.c_void_p
_out = ct.POINTER(_ptr)


def native(dll, name, result, *params):
    function = getattr(dll, name)
    function.argtypes = params
    function.restype = result
    return function


def check(hresult):
    if hresult < 0:
        raise OSError(f'Windows Hello returned 0x{hresult & 0xffffffff:08x}')


def method(interface, slot, result, *params):
    vtable = ct.cast(interface, ct.POINTER(ct.POINTER(_ptr))).contents
    return ct.WINFUNCTYPE(result, _ptr, *params)(vtable[slot])


def guid(value):
    return (ct.c_ubyte * 16).from_buffer_copy(value.bytes_le)


@contextmanager
def owned_interface():
    pointer = _ptr()
    try:
        yield pointer
    finally:
        if pointer:
            method(pointer, 2, wt.ULONG)(pointer)  # IUnknown::Release


@contextmanager
def hstring(combase, value):
    string = _ptr()
    create = native(combase, 'WindowsCreateString', wt.LONG, wt.LPCWSTR, wt.UINT, _out)
    check(create(value, len(value), ct.byref(string)))
    try:
        yield string
    finally:
        native(combase, 'WindowsDeleteString', wt.LONG, _ptr)(string)


@contextmanager
def factory(iid):
    combase = ct.WinDLL('combase')
    check(native(combase, 'RoInitialize', wt.LONG, wt.UINT)(1))  # RO_INIT_MULTITHREADED
    try:
        with hstring(combase, VERIFIER) as name, owned_interface() as obj:
            get = native(combase, 'RoGetActivationFactory', wt.LONG, _ptr, _ptr, _out)
            check(get(name, guid(iid), ct.byref(obj)))
            yield combase, obj
    finally:
        native(combase, 'RoUninitialize', None)()


def wait_for_result(operation, seconds, pump=lambda: None):
    with owned_interface() as info:
        # IAsyncOperation<T> exposes IAsyncInfo as a separate interface.
        check(method(operation, 0, wt.LONG, _ptr, _out)(operation, guid(ASYNC_INFO), ct.byref(info)))
        get_status = method(info, 7, wt.LONG, ct.POINTER(ct.c_int))
        status = ct.c_int()
        deadline = time.monotonic() + seconds
        while True:
            check(get_status(info, ct.byref(status)))
            if status.value == 1:  # Completed
                result = ct.c_int()
                check(method(operation, 8, wt.LONG, ct.POINTER(ct.c_int))(operation, ct.byref(result)))
                return result.value
            if status.value != 0:  # Canceled or Error
                raise OSError('Windows Hello did not complete')
            if time.monotonic() >= deadline:
                method(info, 9, wt.LONG)(info)  # IAsyncInfo::Cancel
                raise OSError('Windows Hello timed out')
            pump()
            time.sleep(.05)


def availability():
    """0 is available. None means a temporary error or the policy could not be determined."""
    if sys.getwindowsversion().build < 22000:
        return 1  # HWND consent is supported starting with Windows 11.
    try:
        with factory(STATICS) as (_, verifier), owned_interface() as operation:
            check(method(verifier, 6, wt.LONG, _out)(verifier, ct.byref(operation)))
            return wait_for_result(operation, 3)
    except OSError:
        return None


@contextmanager
def prompt_window():
    user32 = ct.WinDLL('user32', use_last_error=True)
    create = native(user32, 'CreateWindowExW', wt.HWND, wt.DWORD, wt.LPCWSTR, wt.LPCWSTR,
                    wt.DWORD, ct.c_int, ct.c_int, ct.c_int, ct.c_int,
                    wt.HWND, wt.HMENU, wt.HINSTANCE, _ptr)
    # Give the native consent dialog a top-level window owned by this process.
    owner = create(0x80, 'STATIC', 'PI Planner', 0x00C00000, -2147483648, -2147483648,
                   360, 100, None, None, None, None)  # WS_EX_TOOLWINDOW, WS_CAPTION, CW_USEDEFAULT
    if not owner:
        raise ct.WinError(ct.get_last_error())
    try:
        # A launcher may start Python hidden. Show the consent owner independently of STARTUPINFO.
        show = native(user32, 'SetWindowPos', wt.BOOL, wt.HWND, wt.HWND,
                      ct.c_int, ct.c_int, ct.c_int, ct.c_int, wt.UINT)
        if not show(owner, None, 0, 0, 0, 0, 0x0047):  # SHOWWINDOW | NOZORDER | NOMOVE | NOSIZE
            raise ct.WinError(ct.get_last_error())
        native(user32, 'SetForegroundWindow', wt.BOOL, wt.HWND)(owner)
        peek = native(user32, 'PeekMessageW', wt.BOOL, ct.POINTER(wt.MSG), wt.HWND, wt.UINT, wt.UINT, wt.UINT)
        dispatch = native(user32, 'DispatchMessageW', ct.c_ssize_t, ct.POINTER(wt.MSG))
        message = wt.MSG()

        def pump():
            while peek(ct.byref(message), None, 0, 0, 1):
                dispatch(ct.byref(message))

        yield owner, pump
    finally:
        native(user32, 'DestroyWindow', wt.BOOL, wt.HWND)(owner)


def verify():
    if not _prompt.acquire(blocking=False):
        return False
    try:
        with factory(INTEROP) as (combase, verifier), prompt_window() as (owner, pump):
            with hstring(combase, 'Sign in to PI Planner with your saved Jira account') as message:
                with owned_interface() as operation:
                    request = method(verifier, 6, wt.LONG, wt.HWND, _ptr, _ptr, _out)
                    check(request(verifier, owner, message, guid(VERIFY_RESULT), ct.byref(operation)))
                    return wait_for_result(operation, 90, pump) == 0  # Verified
    except OSError:
        return False
    finally:
        _prompt.release()
