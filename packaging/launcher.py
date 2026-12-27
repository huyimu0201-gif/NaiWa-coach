"""Windowed executable with the same redirected CLI and stdio MCP as Python."""

import os
import sys


def _redirected_stdio():
    # PyInstaller windowed builds set sys.std* to None. Preserve inherited
    # pipes and attach an existing parent console for explicit CLI calls only.
    import _winapi
    import ctypes
    import msvcrt

    if not _winapi.GetStdHandle(_winapi.STD_OUTPUT_HANDLE):
        ctypes.windll.kernel32.AttachConsole(-1)
    for attr, handle_id, mode in (
        ("stdin", _winapi.STD_INPUT_HANDLE, "r"),
        ("stdout", _winapi.STD_OUTPUT_HANDLE, "w"),
        ("stderr", _winapi.STD_ERROR_HANDLE, "w"),
    ):
        if getattr(sys, attr) is not None:
            continue
        handle = _winapi.GetStdHandle(handle_id)
        if handle:
            flags = os.O_RDONLY if mode == "r" else os.O_WRONLY
            fd = msvcrt.open_osfhandle(handle, flags | os.O_BINARY)
            stream = open(fd, mode, encoding="utf-8", buffering=1)
        else:
            stream = open(os.devnull, mode, encoding="utf-8")
        setattr(sys, attr, stream)


def launch():
    if len(sys.argv) == 1:
        import ctypes
        from cram_coach import desktop
        from cram_coach.db import DEFAULT

        try:
            return desktop.run(DEFAULT)
        except desktop.AlreadyRunning:
            message = "这个学习库已在桌面窗口中打开。"
        except Exception:
            message = (
                "无法启动本地学习服务。请检查学习库、WebView2 运行时或使用 --web。"
            )
        ctypes.windll.user32.MessageBoxW(None, message, "NaiWa Coach", 0x30)
        return 2
    if os.name == "nt" and sys.stdout is None:
        _redirected_stdio()
    from cram_coach.cli import main

    return main()


if __name__ == "__main__":
    raise SystemExit(launch())
