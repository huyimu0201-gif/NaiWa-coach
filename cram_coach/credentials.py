"""Current-user protection for keys written by the Windows settings editor."""

import base64
import ctypes
import os


class _Blob(ctypes.Structure):
    _fields_ = [("size", ctypes.c_uint32), ("data", ctypes.c_void_p)]


def _dpapi(value, *, decrypt=False):
    buf = ctypes.create_string_buffer(value)
    source = _Blob(len(value), ctypes.addressof(buf))
    result = _Blob()
    api = ctypes.windll.crypt32
    transform = api.CryptUnprotectData if decrypt else api.CryptProtectData
    # CRYPTPROTECT_UI_FORBIDDEN. No machine-wide scope or interactive prompts.
    if not transform(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(result)):
        raise ValueError("Windows credential protection unavailable")
    try:
        return ctypes.string_at(result.data, result.size)
    finally:
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(result.data))


def protect(web):
    if os.name == "nt":
        for field in ("api_key", "anthropic_api_key"):
            if web.get(field):
                data = _dpapi(web.pop(field).encode("utf8"))
                web[field + "_dpapi"] = base64.b64encode(data).decode("ascii")


def unlock(web):
    for field in ("api_key", "anthropic_api_key"):
        protected = web.pop(field + "_dpapi", None)
        if protected is None:
            continue
        web[field] = ""
        if os.name == "nt":
            try:
                data = base64.b64decode(protected, validate=True)
                web[field] = _dpapi(data, decrypt=True).decode("utf8")
            except (ValueError, TypeError):
                # Copied profiles remain usable offline. Never send ciphertext.
                pass
