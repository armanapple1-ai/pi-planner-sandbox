"""Windows HTTPS provisioning using Python's standard library and Windows CNG.

No PowerShell, external cryptography packages, persisted Windows key containers,
trust-store edits or downloads. CNG generates RSA keys and signs SHA-256 hashes;
the small DER helpers below only serialize certificate/key structures.
Windows API format contracts:
https://learn.microsoft.com/windows/win32/api/bcrypt/ns-bcrypt-bcrypt_rsakey_blob
https://learn.microsoft.com/windows/win32/api/bcrypt/nf-bcrypt-bcryptsignhash
"""
import base64
import ctypes as C
from ctypes import wintypes as W
from datetime import datetime, timedelta, timezone
import hashlib
import ipaddress
import os
from pathlib import Path
import secrets
import struct


def api(dll, name, result, *arguments):
    fn = getattr(dll, name)
    fn.restype, fn.argtypes = result, arguments
    return fn


kernel = C.WinDLL('kernel32', use_last_error=True)
advapi = C.WinDLL('advapi32', use_last_error=True)
bcrypt = C.WinDLL('bcrypt', use_last_error=True)
close = api(kernel, 'CloseHandle', W.BOOL, W.HANDLE)
local_free = api(kernel, 'LocalFree', C.c_void_p, C.c_void_p)
open_process = api(kernel, 'OpenProcess', W.HANDLE, W.DWORD, W.BOOL, W.DWORD)
get_current_process = api(kernel, 'GetCurrentProcess', W.HANDLE)
open_token = api(advapi, 'OpenProcessToken', W.BOOL, W.HANDLE, W.DWORD, C.POINTER(W.HANDLE))
get_token = api(advapi, 'GetTokenInformation', W.BOOL, W.HANDLE, C.c_int, C.c_void_p, W.DWORD, C.POINTER(W.DWORD))
sid_string = api(advapi, 'ConvertSidToStringSidW', W.BOOL, C.c_void_p, C.POINTER(W.LPWSTR))
convert_sd = api(advapi, 'ConvertStringSecurityDescriptorToSecurityDescriptorW', W.BOOL, W.LPCWSTR, W.DWORD, C.POINTER(C.c_void_p), C.POINTER(W.DWORD))
set_security = api(advapi, 'SetFileSecurityW', W.BOOL, W.LPCWSTR, W.DWORD, C.c_void_p)
get_times = api(kernel, 'GetProcessTimes', W.BOOL, W.HANDLE, *([C.POINTER(W.FILETIME)] * 4))
get_image = api(kernel, 'QueryFullProcessImageNameW', W.BOOL, W.HANDLE, W.DWORD, W.LPWSTR, C.POINTER(W.DWORD))
get_exit = api(kernel, 'GetExitCodeProcess', W.BOOL, W.HANDLE, C.POINTER(W.DWORD))
terminate = api(kernel, 'TerminateProcess', W.BOOL, W.HANDLE, W.UINT)
wait_process = api(kernel, 'WaitForSingleObject', W.DWORD, W.HANDLE, W.DWORD)


def checked(value):
    if not value:
        raise C.WinError(C.get_last_error())
    return value


def owner_sid():
    handle = W.HANDLE()
    checked(open_token(get_current_process(), 8, C.byref(handle)))
    try:
        size = W.DWORD()
        get_token(handle, 1, None, 0, C.byref(size))
        buffer = C.create_string_buffer(size.value)
        checked(get_token(handle, 1, buffer, size, C.byref(size)))
        sid = C.cast(buffer, C.POINTER(C.c_void_p))[0]
        text = W.LPWSTR()
        checked(sid_string(sid, C.byref(text)))
        try:
            return text.value
        finally:
            local_free(C.cast(text, C.c_void_p))
    finally:
        close(handle)


def private_directory(path):
    path = Path(path)
    path.mkdir(parents=True, exist_ok=True)
    descriptor = C.c_void_p()
    sddl = f'D:P(A;OICI;FA;;;{owner_sid()})(A;OICI;FA;;;SY)'
    checked(convert_sd(sddl, 1, C.byref(descriptor), None))
    try:
        # Only the DACL is changed; no ownership or audit privilege is requested.
        checked(set_security(str(path), 0x80000004, descriptor))
    finally:
        local_free(descriptor)


def process_identity(pid, kill=False, expected=None):
    handle = open_process(0x1000 | (0x100001 if kill else 0), False, pid)
    if not handle:
        error = C.get_last_error()
        if error == 87:
            return None
        raise C.WinError(error)
    try:
        status = W.DWORD()
        checked(get_exit(handle, C.byref(status)))
        if status.value != 259:
            return None
        times = [W.FILETIME() for _ in range(4)]
        checked(get_times(handle, *[C.byref(t) for t in times]))
        created = times[0].dwHighDateTime << 32 | times[0].dwLowDateTime
        name, size = C.create_unicode_buffer(32768), W.DWORD(32768)
        checked(get_image(handle, 0, name, C.byref(size)))
        identity = {'pid': pid, 'created': created, 'python': os.path.normcase(name.value)}
        if kill:
            if identity != expected:
                raise RuntimeError('Recorded PID belongs to a different process. Nothing was stopped.')
            checked(terminate(handle, 0))
            if wait_process(handle, 10000) != 0:
                raise RuntimeError('Server termination has not completed.')
        return identity
    finally:
        close(handle)


def der(tag, data):
    size = len(data)
    length = bytes([size]) if size < 128 else (lambda b: bytes([128 | len(b)]) + b)(size.to_bytes((size.bit_length()+7)//8, 'big'))
    return bytes([tag]) + length + data


def sequence(*items):
    return der(0x30, b''.join(items))


def integer(value):
    raw = value.to_bytes(max(1, (value.bit_length()+7)//8), 'big')
    return der(2, (b'\0' if raw[0] & 128 else b'') + raw)


def oid(text):
    parts = list(map(int, text.split('.')))
    result = bytes([40*parts[0] + parts[1]])
    for value in parts[2:]:
        groups = [value & 127]
        while value >> 7:
            value >>= 7
            groups.insert(0, 128 | (value & 127))
        result += bytes(groups)
    return der(6, result)


def pem(label, data):
    encoded = base64.b64encode(data).decode('ascii')
    return f'-----BEGIN {label}-----\n' + '\n'.join(encoded[i:i+64] for i in range(0,len(encoded),64)) + f'\n-----END {label}-----\n'


def make_certificate(address):
    """Return (certificate DER, certificate PEM, PKCS8 PEM, expiry ISO)."""
    pointer, ulong = C.c_void_p, W.ULONG
    open_algorithm = api(bcrypt, 'BCryptOpenAlgorithmProvider', C.c_long, C.POINTER(pointer), W.LPCWSTR, W.LPCWSTR, ulong)
    generate = api(bcrypt, 'BCryptGenerateKeyPair', C.c_long, pointer, C.POINTER(pointer), ulong, ulong)
    finalize = api(bcrypt, 'BCryptFinalizeKeyPair', C.c_long, pointer, ulong)
    export = api(bcrypt, 'BCryptExportKey', C.c_long, pointer, pointer, W.LPCWSTR, pointer, ulong, C.POINTER(ulong), ulong)
    sign = api(bcrypt, 'BCryptSignHash', C.c_long, pointer, pointer, pointer, ulong, pointer, ulong, C.POINTER(ulong), ulong)
    verify = api(bcrypt, 'BCryptVerifySignature', C.c_long, pointer, pointer, pointer, ulong, pointer, ulong, ulong)
    destroy = api(bcrypt, 'BCryptDestroyKey', C.c_long, pointer)
    close_algorithm = api(bcrypt, 'BCryptCloseAlgorithmProvider', C.c_long, pointer, ulong)

    def nt(status):
        if status < 0:
            raise OSError(f'Windows cryptography failed (0x{status & 0xffffffff:08X}).')

    algorithm, key = pointer(), pointer()
    nt(open_algorithm(C.byref(algorithm), 'RSA', None, 0))
    try:
        nt(generate(algorithm, C.byref(key), 3072, 0))
        nt(finalize(key, 0))
        size = ulong()
        nt(export(key, None, 'RSAFULLPRIVATEBLOB', None, 0, C.byref(size), 0))
        blob = C.create_string_buffer(size.value)
        nt(export(key, None, 'RSAFULLPRIVATEBLOB', blob, size, C.byref(size), 0))
        magic, bits, exp_size, mod_size, p_size, q_size = struct.unpack_from('<6I', blob.raw)
        if magic != 0x33415352 or bits != 3072:
            raise RuntimeError('Unexpected Windows RSA key format.')
        cursor, values = 24, []
        for count in [exp_size, mod_size, p_size, q_size, p_size, q_size, p_size, mod_size]:
            values.append(int.from_bytes(blob.raw[cursor:cursor+count], 'big'))
            cursor += count
        exponent, modulus, p, q, dp, dq, coefficient, private = values
        rsa_algorithm = sequence(oid('1.2.840.113549.1.1.1'), der(5,b''))
        private_der = sequence(*map(integer, [0,modulus,exponent,private,p,q,dp,dq,coefficient]))
        pkcs8 = sequence(integer(0), rsa_algorithm, der(4,private_der))
        public_key = sequence(rsa_algorithm, der(3,b'\0'+sequence(integer(modulus),integer(exponent))))
        signature_algorithm = sequence(oid('1.2.840.113549.1.1.11'), der(5,b''))
        name = sequence(der(0x31,sequence(oid('2.5.4.3'),der(12,f'PI Planner on {address}'.encode()))))
        now = datetime.now(timezone.utc)
        expiry = now + timedelta(days=180)

        def date(value):
            if value.year < 2050:
                return der(23,value.strftime('%y%m%d%H%M%SZ').encode())
            return der(24,value.strftime('%Y%m%d%H%M%SZ').encode())

        def extension(number, content, critical=False):
            return sequence(oid(number), *([der(1,b'\xff')] if critical else []), der(4,content))

        extensions = sequence(
            extension('2.5.29.19',sequence(),True),
            extension('2.5.29.15',der(3,b'\x05\xa0'),True),
            extension('2.5.29.37',sequence(oid('1.3.6.1.5.5.7.3.1'))),
            extension('2.5.29.17',sequence(der(0x87,ipaddress.IPv4Address(address).packed))))
        tbs = sequence(der(0xa0,integer(2)),integer(secrets.randbits(159) or 1),signature_algorithm,
                       name,sequence(date(now-timedelta(minutes=5)),date(expiry)),name,public_key,der(0xa3,extensions))
        digest = C.create_string_buffer(hashlib.sha256(tbs).digest())

        class Padding(C.Structure):
            _fields_ = [('algorithm', W.LPCWSTR)]

        padding = Padding('SHA256')
        nt(sign(key,C.byref(padding),digest,32,None,0,C.byref(size),2))
        signature = C.create_string_buffer(size.value)
        nt(sign(key,C.byref(padding),digest,32,signature,size,C.byref(size),2))
        nt(verify(key,C.byref(padding),digest,32,signature,size,2))
        certificate = sequence(tbs,signature_algorithm,der(3,b'\0'+signature.raw[:size.value]))
        return certificate,pem('CERTIFICATE',certificate),pem('PRIVATE KEY',pkcs8),expiry.isoformat()
    finally:
        if key:
            destroy(key)
        close_algorithm(algorithm,0)
